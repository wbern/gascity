package tmux

import (
	"crypto/sha256"
	"fmt"
	"regexp"
	"slices"
	"strconv"
	"strings"
	"unicode/utf8"

	"github.com/gastownhall/gascity/internal/runtime"
)

// ---------------------------------------------------------------------------
// Pane-based AskUserQuestion detection
// ---------------------------------------------------------------------------
//
// Claude Code's AskUserQuestion tool opens a dialog that owns the pane's input:
// a submitted Enter selects the focused option, so any typed nudge answers it.
// Two layouts are in use. Claude Code 2.1.304 through 2.1.322 draw the question
// page like this:
//
//	 ←  ☐ Scope  ☐ Approach  ☐ Timing  ✔ Submit  →
//	Which scope should the change cover?
//	❯ 1. Small
//	     Only the bug fix
//	  4. Type something.
//	 5. Chat about this
//	Enter to select · Tab/Arrow keys to navigate · Esc to cancel
//
// and 2.1.355 draws it under a full-width rule with an "Ask" lead row (a tab
// strip ending in "Submit" when the call carries several questions, whose
// active tab is told apart by reverse video only), no chips, and a lowercase
// footer of hints:
//
//	Ask · Scope
//
//	Which scope should the change cover?
//	❯ 1. Small
//	     Only the bug fix
//	  3. Type something else
//
//	↑/↓ to navigate · enter to select · esc to cancel
//
// The live dialog is keyed by its footer alone, as the pane's bottom-most
// block. The footer is read as a list of "<keys> to <verb>" hints separated by
// " · " (askUserQuestionHintSep), case-folded, never as one sentence: a hint
// the release adds or reorders ("←/→ to switch", "ctrl+g to edit in Vim") does
// not matter, and a narrow pane that drops hints still leaves the two that do.
// The footer is a question's when its last hint is "esc to cancel" and one of
// its hints is "enter to select" (a page a number key answers) or "space to
// toggle" (a multi-select page). Every other dialog gc handles ends in a
// different footer — resume and the spend-limit modal in "enter to confirm ·
// esc to cancel", an approval in "tab to amend · esc to cancel", the Codex
// model-switch modal in "Press enter to confirm or esc to go back", and the
// session-limit chooser and the feedback dialog in their options.
//
// The rows above the footer are display fields only: the cursor, the chips
// and the question text change across releases, focus in the free-text row
// draws no ❯ cursor, and an answered question's chip reads ☒ instead of ☐.
// The page's top is its header row (a chip row or the "Ask" lead row), else the
// full-width rule above it, else the non-blank block the footer caps.
//
// A questionnaire ends on a review page. Claude Code 2.1.322 draws it without a
// footer, anchored by "Review your answers" or the ✔ Submit chips:
//
//	 ←  ☒ Q1  ☒ Q2  ☒ Q3  ☒ Q4  ✔ Submit  →
//	Review your answers
//	 …
//	Ready to submit your answers?
//	❯ 1. Submit answers
//	2. Cancel
//
// Its key there is its own bottom-most block: the two-option "Submit answers /
// Cancel" menu under "Ready to submit your answers?", blank rows between them
// allowed. Claude Code 2.1.355 draws it as a question page whose tab strip ends
// in "Submit", whose rows above the menu are the answers ("Size:  Small") and
// whose menu is "Submit answers / Cancel"; it asks no "Ready to submit your
// answers?" and keeps the question footer. One Enter on this page submits every
// answer.
//
// An option's number key answers a single-select page, but not two other
// forms of it, which are answered in the terminal (TerminalOnly). A
// multi-select page draws a checkbox before each label ("❯ 1. [ ] Cheese",
// "[✔]" once ticked; testdata/claude-question/question-multiselect-*.txt) and
// the key ticks that option in place. A page whose options carry previews
// adds "n to add notes" to its footer, and there the key only moves the focus.
//
// The dialog is live only while the footer is the last thing on screen. Once
// it is answered the frame stays in scrollback with the agent's output (or
// the idle composer) beneath it, so a footer with anything below it is
// history.
//
// The matcher is verified against the captures under testdata/claude-question
// (see the fixture tests for each one's provenance). A form it misses reads as
// no question and is delivered to as it was before this guard existed.

var (
	// askUserQuestionHeaderRe matches the tab-chip header row of Claude Code
	// 2.1.322 and earlier. A multi-question dialog leads it with the tab arrow
	// ("← ☐ Approach … ✔ Submit →") and an answered question's chip reads ☒.
	// Display only: the header never decides whether a dialog is live.
	askUserQuestionHeaderRe = regexp.MustCompile(`^\s*(?:←\s*)?[☒☐]\s+(.+)$`)

	// askUserQuestionLeadRe matches the "Ask" lead row of Claude Code 2.1.355:
	// "Ask · <header>" for one question, or the tab strip "Ask  Size ✔   Font
	// Submit" for several (submatch 1 and 2 respectively).
	askUserQuestionLeadRe = regexp.MustCompile(`^\s*Ask(?: · (\S.*?)|\s{2,}(\S.*?))\s*$`)

	// askUserQuestionRuleRe matches a full-width rule row.
	askUserQuestionRuleRe = regexp.MustCompile(`^\s*─{10,}\s*$`)

	// askUserQuestionOptionRe matches a numbered option row; the focused one
	// carries the cursor glyph. Focus in the free-text row draws no cursor, so
	// the glyph is a display field too.
	askUserQuestionOptionRe = regexp.MustCompile(`^(❯\s+)?(\d+)\.\s*(.*)$`)

	// askUserQuestionCheckboxRe matches the checkbox a multi-select page
	// draws before an option's label: "[ ]", or "[✔]" once ticked.
	askUserQuestionCheckboxRe = regexp.MustCompile(`^\[.\](?:\s+|$)`)
)

// The hints a question footer is read for, case-folded.
const (
	askUserQuestionHintSep     = " · "
	askUserQuestionHintCancel  = "esc to cancel"
	askUserQuestionHintSelect  = "enter to select"
	askUserQuestionHintToggle  = "space to toggle"
	askUserQuestionHintVerbSep = " to "
)

// askUserQuestionPreviewHint ends the hint a footer carries when the page's
// options show previews, which a number key only focuses ("n to add notes").
const askUserQuestionPreviewHint = "to add notes"

// A questionHintMaxKeys-word key name and a questionHintMaxVerb-word verb
// bound a footer hint: "Tab/Arrow keys to navigate", "ctrl+g to edit in Vim".
// Prose that happens to end in "esc to cancel" is longer on one side or has a
// second " to ".
const (
	questionHintMaxKeys = 2
	questionHintMaxVerb = 4
)

// questionReviewPrompt is the question a review page asks, named on the page
// itself by Claude Code 2.1.322 and implied by the 2.1.355 page.
const questionReviewPrompt = "Ready to submit your answers?"

// Why a number key does not answer a question page (TerminalOnly).
const (
	questionMultiSelect  = "a multi-select page, where an option's key ticks it in place"
	questionWithPreviews = "a page whose options show previews, where an option's key only focuses it"
)

const (
	// askUserQuestionFooterWrapRows is how many rows from the pane's bottom
	// the footer may span: its own row plus the adjacent rows a narrow pane
	// wraps it onto, joined before its hints are read.
	askUserQuestionFooterWrapRows = 3

	// questionDialogMaxRows bounds how far above the footer the question
	// page's header row or rule may sit.
	questionDialogMaxRows = 60

	// askUserQuestionPromptMax bounds, in runes, the text a client is shown
	// for a question: the prompt Pending reports and the description a
	// refusal carries.
	askUserQuestionPromptMax = 400
)

// parsedQuestion is the AskUserQuestion dialog a pane shows.
type parsedQuestion struct {
	Header   string
	Question string
	// Choices are the numbered options' labels in pane order, without a
	// multi-select page's checkboxes.
	Choices []string
	// Numbers are the options' numbers, parallel to Choices: the key that
	// selects each.
	Numbers []int
	// Focused is the label of the highlighted option, empty when the dialog
	// draws no cursor.
	Focused string
	// Summary is a review page's rows above its prompt, top first: each
	// question and the answer it got. Every review page asks the same
	// thing, so these rows are what tell one questionnaire's apart.
	Summary []string
	// TerminalOnly, when set, says why an option's number key does not
	// answer the page: it is answered in the terminal instead.
	TerminalOnly string
	// Cancelable reports a page whose footer offers "Esc to cancel": a
	// question page, which Escape cancels (QuestionDismissAction). The
	// review page offers no such key; its Cancel option is selected.
	Cancelable bool
}

// parseQuestionDialog returns the open AskUserQuestion dialog the pane lines
// show — its question page or its review page — or nil when they show none.
func parseQuestionDialog(lines []string) *parsedQuestion {
	if q := parseQuestionPage(lines); q != nil {
		return q
	}
	return parseReviewPage(lines)
}

// parseQuestionPage returns the question dialog whose footer is the pane's
// bottom-most block, or nil. The footer is the key; everything above it is
// display.
func parseQuestionPage(lines []string) *parsedQuestion {
	block := trimTrailingBlankRows(lines)
	footer, hints := questionFooterRow(block)
	if footer < 0 {
		return nil
	}

	header, rows := questionPageRows(block, footer)
	q, lead := readQuestionRows(rows)
	q.Cancelable = true
	q.Header = header.text
	if slices.ContainsFunc(hints, func(h string) bool { return strings.HasSuffix(h, askUserQuestionPreviewHint) }) {
		q.TerminalOnly = questionWithPreviews
	}
	if header.tabs && isReviewMenu(q) {
		// Escape on the review page is unverified (it declines a
		// multi-select page's whole questionnaire), so the page is canceled
		// by selecting its Cancel option, as 2.1.322's footerless one is.
		q.Question = questionReviewPrompt
		q.Summary = lead
		q.Cancelable = false
		q.TerminalOnly = ""
		return q
	}
	q.Question = strings.Join(lead, " ")
	return q
}

// questionHeader is the header row of a question page.
type questionHeader struct {
	text string
	// tabs reports the "Ask  Size ✔   Font   Submit" tab strip of a call with
	// several questions, which ends in its Submit tab.
	tabs bool
}

// questionHeaderRow reads row as a page's header: a 2.1.322 chip row or the
// 2.1.355 "Ask" lead row.
func questionHeaderRow(row string) (questionHeader, bool) {
	if m := askUserQuestionHeaderRe.FindStringSubmatch(row); m != nil {
		return questionHeader{text: strings.TrimSpace(m[1])}, true
	}
	m := askUserQuestionLeadRe.FindStringSubmatch(row)
	if m == nil {
		return questionHeader{}, false
	}
	if m[1] != "" {
		return questionHeader{text: m[1]}, true
	}
	strip := strings.Join(strings.Fields(m[2]), " ")
	return questionHeader{text: strip, tabs: strings.HasSuffix(strip, "Submit")}, true
}

// questionPageRows returns the page's header, if it draws one, and the rows
// between the page's top and the footer. The top is the header row, else the
// full-width rule above the page when the rows under it read as a page, else
// the non-blank block the footer caps.
func questionPageRows(block []string, footer int) (questionHeader, []string) {
	rule := -1
	for i := footer - 1; i >= 0 && footer-i <= questionDialogMaxRows; i-- {
		if header, ok := questionHeaderRow(block[i]); ok {
			return header, block[i+1 : footer]
		}
		if rule < 0 && askUserQuestionRuleRe.MatchString(block[i]) {
			rule = i
		}
	}
	// A rule can sit inside a page (2.1.322 draws one above its "Chat about
	// this" row), so it bounds the page only where a question and options
	// stand under it.
	if rule >= 0 {
		if q, lead := readQuestionRows(block[rule+1 : footer]); len(q.Choices) > 0 && len(lead) > 0 {
			return questionHeader{}, block[rule+1 : footer]
		}
	}
	top := footer
	for top > 0 && strings.TrimSpace(block[top-1]) != "" && footer-(top-1) <= questionDialogMaxRows {
		top--
	}
	return questionHeader{}, block[top:footer]
}

// readQuestionRows reads a page's rows between its header and its footer: the
// numbered options, and the rows ahead of the first one (the question, or a
// review page's answers), trimmed, top first. Rows below an option that are
// not options (its description, the multi-select page's Submit row) are
// display only.
func readQuestionRows(rows []string) (*parsedQuestion, []string) {
	q := &parsedQuestion{}
	var lead []string
	for _, line := range rows {
		trimmed := strings.TrimSpace(line)
		if trimmed == "" {
			continue
		}
		if m := askUserQuestionOptionRe.FindStringSubmatch(trimmed); m != nil {
			label := strings.TrimSpace(m[3])
			// The checkbox is the option's state, not its label: ticking it
			// leaves the page, and so its request ID, the same.
			if box := askUserQuestionCheckboxRe.FindString(label); box != "" {
				label = label[len(box):]
				q.TerminalOnly = questionMultiSelect
			}
			number, _ := strconv.Atoi(m[2])
			q.Choices = append(q.Choices, label)
			q.Numbers = append(q.Numbers, number)
			if m[1] != "" {
				q.Focused = label
			}
			continue
		}
		if len(q.Choices) == 0 {
			lead = append(lead, strings.TrimSpace(strings.TrimPrefix(trimmed, "│")))
		}
	}
	return q, lead
}

// isReviewMenu reports whether q's options are the review page's menu:
// 1. Submit answers, 2. Cancel.
func isReviewMenu(q *parsedQuestion) bool {
	return slices.Equal(q.Choices, reviewMenuLabels) && slices.Equal(q.Numbers, []int{1, 2})
}

// reviewMenuLabels are the review page's two options, in pane order.
var reviewMenuLabels = []string{"Submit answers", "Cancel"}

// questionFooterRow returns the index in block, which ends in a non-blank
// row, of the row the footer starts on, and the footer's hints, case-folded;
// or -1. The footer must own the pane's bottom: its rows are block's last
// ones, so a footer with a composer or output standing below it does not match,
// however it is wrapped. A wrap puts the footer on adjacent rows, so a blank
// row ends it.
func questionFooterRow(block []string) (int, []string) {
	top := len(block)
	for top > 0 && len(block)-top < askUserQuestionFooterWrapRows && strings.TrimSpace(block[top-1]) != "" {
		top--
	}
	// Bottom-most candidate first: the footer's own row, then any row it
	// wrapped onto above it. A wrapped row left above the start that matches
	// is a row of the page, which reads only what precedes its options.
	for start := len(block) - 1; start >= top; start-- {
		if hints, ok := questionFooterHints(joinTrimmedRows(block[start:])); ok {
			return start, hints
		}
	}
	return -1, nil
}

// footerHints reads text as a footer's hint list: hints separated by " · ",
// each "<keys> to <verb>", case-folded.
func footerHints(text string) ([]string, bool) {
	parts := strings.Split(text, askUserQuestionHintSep)
	hints := make([]string, 0, len(parts))
	for _, part := range parts {
		hint := strings.ToLower(strings.TrimSpace(part))
		keys, verb, ok := strings.Cut(hint, askUserQuestionHintVerbSep)
		if !ok || strings.Contains(verb, askUserQuestionHintVerbSep) ||
			len(strings.Fields(keys)) < 1 || len(strings.Fields(keys)) > questionHintMaxKeys ||
			len(strings.Fields(verb)) < 1 || len(strings.Fields(verb)) > questionHintMaxVerb {
			return nil, false
		}
		hints = append(hints, hint)
	}
	return hints, true
}

// questionFooterHints reads text as a question footer: a hint list that ends
// in "esc to cancel" and offers "enter to select" or "space to toggle".
func questionFooterHints(text string) ([]string, bool) {
	hints, ok := footerHints(text)
	if !ok || hints[len(hints)-1] != askUserQuestionHintCancel {
		return nil, false
	}
	if !slices.Contains(hints, askUserQuestionHintSelect) && !slices.Contains(hints, askUserQuestionHintToggle) {
		return nil, false
	}
	return hints, true
}

// joinTrimmedRows joins rows, each trimmed, with single spaces: the text of a
// line the pane wrapped across them.
func joinTrimmedRows(rows []string) string {
	trimmed := make([]string, 0, len(rows))
	for _, row := range rows {
		trimmed = append(trimmed, strings.TrimSpace(row))
	}
	return strings.Join(trimmed, " ")
}

// trimTrailingBlankRows drops the blank rows a capture ends with, so the
// dialog is matched as the pane's bottom-most block.
func trimTrailingBlankRows(lines []string) []string {
	end := len(lines)
	for end > 0 && strings.TrimSpace(lines[end-1]) == "" {
		end--
	}
	return lines[:end]
}

// lastNonBlankRows returns the indexes of the last n non-blank rows of lines,
// top first, or of as many as lines holds.
func lastNonBlankRows(lines []string, n int) []int {
	rows := make([]int, n)
	k := n
	for i := len(lines) - 1; i >= 0 && k > 0; i-- {
		if strings.TrimSpace(lines[i]) != "" {
			k--
			rows[k] = i
		}
	}
	return rows[k:]
}

// parseReviewPage returns the dialog's review page — the pane's bottom-most
// non-blank rows are the "Submit answers / Cancel" menu under "Ready to submit
// your answers?" — or nil. Blank rows may stand between the three, as they do
// between a question page's question and its options. One Enter on this page
// submits every answer.
func parseReviewPage(lines []string) *parsedQuestion {
	rows := lastNonBlankRows(lines, 3)
	if len(rows) < 3 || strings.TrimSpace(lines[rows[0]]) != questionReviewPrompt {
		return nil
	}
	prompt := rows[0]
	q := &parsedQuestion{Question: questionReviewPrompt}
	labels := reviewMenuLabels
	for k, row := range rows[1:] {
		m := askUserQuestionOptionRe.FindStringSubmatch(strings.TrimSpace(lines[row]))
		if m == nil || m[2] != fmt.Sprint(k+1) || strings.TrimSpace(m[3]) != labels[k] {
			return nil
		}
		q.Choices = append(q.Choices, labels[k])
		q.Numbers = append(q.Numbers, k+1)
		if m[1] != "" {
			q.Focused = labels[k]
		}
	}
	// The menu alone could be quoted history at the pane's bottom; the page
	// is live only with its anchor above: the "Review your answers" heading
	// or the ✔ Submit tab strip with its ☐/☒ chips. The rows between the
	// anchor and the prompt are the answers under review.
	anchored := false
	for i := prompt - 1; i >= 0 && prompt-i <= questionDialogMaxRows; i-- {
		row := lines[i]
		if askUserQuestionHeaderRe.MatchString(row) && q.Header == "" {
			q.Header = strings.TrimSpace(askUserQuestionHeaderRe.FindStringSubmatch(row)[1])
		}
		if strings.Contains(row, "Review your answers") ||
			(strings.Contains(row, "✔ Submit") && (strings.Contains(row, "☐") || strings.Contains(row, "☒"))) {
			anchored = true
			break
		}
		if trimmed := strings.TrimSpace(row); trimmed != "" {
			q.Summary = append(q.Summary, trimmed)
		}
	}
	if !anchored {
		return nil
	}
	slices.Reverse(q.Summary)
	return q
}

// promptText renders the description a client shows for the pending question:
// its header, the question and the visible choices, bounded.
func (q *parsedQuestion) promptText() string {
	text := q.Header
	if q.Question != "" {
		text += ": " + q.Question
	}
	if len(q.Choices) > 0 {
		text += " [" + strings.Join(q.Choices, " | ") + "]"
	}
	return boundPromptText(text)
}

// boundPromptText cuts text a client is shown for a question to
// askUserQuestionPromptMax runes, ending a cut one in an ellipsis.
func boundPromptText(text string) string {
	if utf8.RuneCountInString(text) <= askUserQuestionPromptMax {
		return text
	}
	return string([]rune(text)[:askUserQuestionPromptMax-1]) + "…"
}

// requestID is the stable ID of the page on screen: the same on every look
// while the page stays open, and different on the next one. It covers the
// question, the choices and a review page's Summary, never the header's ☐/☒
// chips, a multi-select page's checkboxes or the focused option, which change
// while the dialog is the same page: a multiSelect toggle ticks a checkbox
// and flips a chip, arrows move the cursor.
func (q *parsedQuestion) requestID() string {
	text := q.Question + "\x00" + strings.Join(q.Choices, "\x00")
	if len(q.Summary) > 0 {
		text += "\x01" + strings.Join(q.Summary, "\x00")
	}
	h := sha256.Sum256([]byte(text))
	return fmt.Sprintf("tmux-question-%x", h[:8])
}

// leftFor reports whether next, the question dialog the pane shows after an
// option of page q was typed (nil for none), is past q: no dialog, or a page
// with another question, such as the review page. A dialog's questions are
// unique, and no redraw of a page changes its question, as one can change its
// option rows (a ticked checkbox, a re-wrapped label).
func (q *parsedQuestion) leftFor(next *parsedQuestion) bool {
	return next == nil || next.Question != q.Question
}

// QuestionSelectAction is the InteractionResponse action that answers a
// question page: its Text names the option to pick, by its label as
// Pending's Options list it or, when no option carries that label, by its
// number.
const QuestionSelectAction = "select"

// QuestionDismissAction is the InteractionResponse action that cancels a
// question dialog without answering it: Respond presses Escape, the key its
// question page's footer offers ("Esc to cancel"), once, as a human at the
// terminal would. It takes no Text. The review page, whose menu offers no
// such key, is canceled by selecting its Cancel option instead.
const QuestionDismissAction = "dismiss"

// questionMetaChoices are the rows a question page offers that answer
// nothing: they open a free-text field or a chat in the terminal, so
// Respond does not pick them and Pending does not offer them.
var questionMetaChoices = map[string]bool{
	"Type something.":     true,
	"Chat about this":     true,
	"Type something else": true,
}

// answerChoices are the labels of the options Respond may pick, in pane
// order: every choice but questionMetaChoices, and none on a TerminalOnly
// page.
func (q *parsedQuestion) answerChoices() []string {
	if q.TerminalOnly != "" {
		return nil
	}
	out := make([]string, 0, len(q.Choices))
	for _, c := range q.Choices {
		if !questionMetaChoices[c] {
			out = append(out, c)
		}
	}
	return out
}

// answerHint says how the page is answered, for a refusal to type at it.
func (q *parsedQuestion) answerHint(session string) string {
	dismiss := ""
	if q.Cancelable {
		dismiss = fmt.Sprintf(", dismiss it with respond (action %q)", QuestionDismissAction)
	}
	if q.TerminalOnly != "" {
		return fmt.Sprintf("answer it in the terminal (gc session attach %s)%s, not by a message: it is %s", session, dismiss, q.TerminalOnly)
	}
	return fmt.Sprintf("answer it with respond (action %q naming an option) or in the terminal (gc session attach %s)%s, not by a message", QuestionSelectAction, session, dismiss)
}

// acceptedActions describes the actions Respond takes on q, for a refusal
// of another one: select naming one of its options, unless the page is
// TerminalOnly, and dismiss, when the page is Cancelable.
func (q *parsedQuestion) acceptedActions() string {
	var actions []string
	if q.TerminalOnly == "" {
		actions = append(actions, fmt.Sprintf("%q naming one of its options [%s]", QuestionSelectAction, strings.Join(q.answerChoices(), " | ")))
	}
	if q.Cancelable {
		actions = append(actions, fmt.Sprintf("%q to cancel it", QuestionDismissAction))
	}
	if len(actions) == 0 {
		return "no action; answer it in the terminal"
	}
	return "action " + strings.Join(actions, " or ")
}

// questionOptionKey returns the key that picks the option response names on
// q: action QuestionSelectAction, its Text one of answerChoices by label
// (case and surrounding space ignored) or, when it is no option's label, by
// number. A TerminalOnly page, another action, a text naming no offered
// option or more than one, and an option no single key selects are refused
// with runtime.ErrInteractionActionUnavailable, whose text names the
// actions the page takes (acceptedActions).
func questionOptionKey(q *parsedQuestion, response runtime.InteractionResponse) (string, error) {
	if response.Action != QuestionSelectAction {
		return "", fmt.Errorf("%w: a question dialog (%s) takes %s, not %q",
			runtime.ErrInteractionActionUnavailable, q.promptText(), q.acceptedActions(), response.Action)
	}
	if q.TerminalOnly != "" {
		return "", fmt.Errorf("%w: the question dialog (%s) is %s; answer it in the terminal, or cancel it with action %q",
			runtime.ErrInteractionActionUnavailable, q.promptText(), q.TerminalOnly, QuestionDismissAction)
	}
	offered := strings.Join(q.answerChoices(), " | ")
	want := strings.TrimSpace(response.Text)
	// A label names its option even where it reads as another option's
	// number (a label "1" on option 2).
	byLabel, byNumber := -1, -1
	for i, label := range q.Choices {
		if questionMetaChoices[label] || i >= len(q.Numbers) {
			continue
		}
		if strings.EqualFold(label, want) {
			if byLabel >= 0 && q.Numbers[byLabel] != q.Numbers[i] {
				return "", fmt.Errorf("%w: %q names more than one option of the question dialog (%s); select it by its number",
					runtime.ErrInteractionActionUnavailable, want, q.promptText())
			}
			byLabel = i
		}
		if byNumber < 0 && strconv.Itoa(q.Numbers[i]) == want {
			byNumber = i
		}
	}
	pick := byLabel
	if pick < 0 {
		pick = byNumber
	}
	if pick < 0 {
		return "", fmt.Errorf("%w: the question dialog (%s) offers no option %q to select; its options are [%s] (free text and chat are answered in the terminal)",
			runtime.ErrInteractionActionUnavailable, q.promptText(), want, offered)
	}
	if n := q.Numbers[pick]; n < 1 || n > 9 {
		return "", fmt.Errorf("%w: option %d (%s) cannot be selected with one key; answer it in the terminal",
			runtime.ErrInteractionActionUnavailable, n, q.Choices[pick])
	}
	return strconv.Itoa(q.Numbers[pick]), nil
}
