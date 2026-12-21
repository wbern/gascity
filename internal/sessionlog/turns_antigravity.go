package sessionlog

import (
	"encoding/json"
	"errors"
	"io"
	"slices"
	"strconv"
	"strings"
	"time"
)

// Antigravity trajectory logs (brain/<conversation>/.system_generated/logs/
// transcript.jsonl). The file is append-only JSONL, one step per line, and
// every step carries a step_index unique within the conversation. A turn is
// one invocation of the agent:
//
//   - An input step (a USER_INPUT, or a SYSTEM_MESSAGE such as a [Message]
//     delivery or a session's opening messages) while no turn is open opens
//     one under its step_index. Further input steps before the turn's first
//     model step join it.
//   - A model step (source MODEL) continues the open turn. With none open it
//     starts nothing: only an input wakes the agent. (3 of 3530 live logs
//     hold such a step, each trailing a recorded end.)
//   - A SYSTEM_MESSAGE after the turn's first model step continues the turn:
//     Antigravity writes PreInvocation hook output before every model call.
//   - A USER_INPUT after the turn's first model step starts a new turn,
//     closing the open one without a status: the agent stopped without
//     recording an end, and was handed new input.
//   - A PLANNER_RESPONSE that is DONE with no tool calls completes the turn;
//     one that is CANCELED cancels it. A GENERIC step in ERROR is a failed
//     tool step within the turn, not the turn's end.
//
// Other steps bear on no turn: SYSTEM_SDK EPHEMERAL_MESSAGE bookkeeping,
// SYSTEM CHECKPOINT, and SYSTEM ERROR_MESSAGE, a provider error the agent
// retries within the turn (mostly followed by more model work; it is text,
// so its class is not read out of it).
//
// A turn that stops without either end (a killed agent, a step the log never
// wrote) stays open, so the family's end is inferred: the worker's idle
// overlay ends it. The transcript records no provider error a turn fails on,
// so TurnScan.Stopped stays zero.

type antigravityTurnFormat struct{}

// agyTurnStep is the subset of a trajectory step the turn scan reads.
type agyTurnStep struct {
	StepIndex *int              `json:"step_index"`
	Source    string            `json:"source"`
	Type      string            `json:"type"`
	Status    string            `json:"status"`
	CreatedAt string            `json:"created_at"`
	ToolCalls []json.RawMessage `json:"tool_calls"`
}

type agyStepKind int

const (
	agyStepOther agyStepKind = iota
	agyStepUserInput
	agyStepSystemInput
	agyStepModel
	agyStepCompleted
	agyStepCancelled
	agyStepMalformed
)

// Antigravity trajectory step vocabulary.
const (
	agySourceModel       = "MODEL"
	agyTypeUserInput     = "USER_INPUT"
	agyTypeSystemMessage = "SYSTEM_MESSAGE"
	agyTypePlanner       = "PLANNER_RESPONSE"
	agyStatusDone        = "DONE"
	agyStatusCanceled    = "CANCELED"
)

// agyParsedStep is a step and its classification.
type agyParsedStep struct {
	step agyTurnStep
	kind agyStepKind
}

// parseAgyTurnStep decodes line and classifies it.
func parseAgyTurnStep(line []byte) agyParsedStep {
	var step agyTurnStep
	if json.Unmarshal(line, &step) != nil {
		// Input classification does not depend on its identity or timestamp.
		var boundary struct {
			Type string `json:"type"`
		}
		if err := json.Unmarshal(line, &boundary); err != nil {
			return agyParsedStep{kind: agyStepMalformed}
		}
		switch boundary.Type {
		case agyTypeUserInput, agyTypeSystemMessage:
			step.Type = boundary.Type
			step.StepIndex = nil
		default:
			return agyParsedStep{kind: agyStepMalformed}
		}
	}
	if strings.TrimSpace(step.Type) == "" {
		return agyParsedStep{kind: agyStepMalformed}
	}
	p := agyParsedStep{step: step, kind: agyStepModel}
	switch {
	case step.Type == agyTypeUserInput:
		p.kind = agyStepUserInput
	case step.Type == agyTypeSystemMessage:
		p.kind = agyStepSystemInput
	case step.Source != agySourceModel:
		p.kind = agyStepOther
	case step.Type == agyTypePlanner && step.Status == agyStatusCanceled:
		p.kind = agyStepCancelled
	case step.Type == agyTypePlanner && step.Status == agyStatusDone && len(step.ToolCalls) == 0:
		p.kind = agyStepCompleted
	}
	return p
}

// isEnd reports whether the step records a turn's end.
func (p agyParsedStep) isEnd() bool {
	return p.kind == agyStepCompleted || p.kind == agyStepCancelled
}

// scan folds the bounded window in chronological order. Only ends matched
// to an open turn enter recent history. A truncated window starts from the
// oldest recorded end, which establishes that no turn is open after it.
func (antigravityTurnFormat) scan(_ string, r io.ReaderAt, size, budget int64) (turnFold, error) {
	var steps []agyParsedStep // newest first
	oldestEnd := -1
	truncated, err := collectTurnLines(r, size, budget, func(line []byte) bool {
		p := parseAgyTurnStep(line)
		steps = append(steps, p)
		if p.isEnd() {
			oldestEnd = len(steps) - 1
		}
		return false
	})
	if err != nil {
		return nil, err
	}
	if truncated {
		if oldestEnd < 0 {
			return nil, ErrTurnStartBeyondBudget
		}
		steps = steps[:oldestEnd]
	}
	fold := &antigravityTurnFold{}
	for _, p := range slices.Backward(steps) {
		fold.addStep(p)
	}
	return fold, nil
}

// antigravityTurnFold folds trajectory steps, oldest first.
type antigravityTurnFold struct {
	ledger turnLedger
	// modelSeen reports that the open turn has a model step.
	modelSeen bool
	ambiguous bool
}

func (f *antigravityTurnFold) add(line []byte) { f.addStep(parseAgyTurnStep(line)) }

func (f *antigravityTurnFold) addStep(p agyParsedStep) {
	step, kind := p.step, p.kind
	l := &f.ledger
	if kind == agyStepMalformed {
		l.malformed++
		f.ambiguous = true
		return
	}
	if f.ambiguous {
		// An end restores a known closed state. Until then, an input
		// could implicitly close a turn whose ending we cannot verify.
		if p.isEnd() {
			f.stepTime(step)
			f.ambiguous, f.modelSeen, l.open = false, false, false
			l.current = ScannedTurn{}
		}
		return
	}
	switch kind {
	case agyStepUserInput:
		if !l.open || f.modelSeen {
			f.begin(step)
		}
	case agyStepSystemInput:
		if !l.open {
			f.begin(step)
		}
	case agyStepModel:
		if l.open {
			f.modelSeen = true
		}
	case agyStepCompleted, agyStepCancelled:
		if !l.open {
			return
		}
		status := TurnStatusCompleted
		if kind == agyStepCancelled {
			status = TurnStatusCancelled
		}
		l.close(f.stepTime(step), status)
		f.modelSeen = false
	}
}

// begin opens a turn at step, under its step_index.
func (f *antigravityTurnFold) begin(step agyTurnStep) {
	id := ""
	if step.StepIndex != nil {
		id = strconv.Itoa(*step.StepIndex)
	}
	if _, ok := validTurnID(id); !ok {
		id = ""
		f.ledger.missingIDs = true
	}
	f.ledger.begin(id, f.stepTime(step))
	f.modelSeen = false
}

// stepTime is step's time, counting it when it does not parse.
func (f *antigravityTurnFold) stepTime(step agyTurnStep) time.Time {
	at, ok := parseTurnTime(step.CreatedAt)
	f.ledger.noteTime(ok)
	return at
}

func (f *antigravityTurnFold) appendable() bool { return true }

func (f *antigravityTurnFold) scan() TurnScan { return f.ledger.snapshot() }

var errAmbiguousAntigravityTurn = errors.New("undecodable Antigravity record obscures the current turn")

func (f *antigravityTurnFold) scanError() error {
	if f.ambiguous {
		return errAmbiguousAntigravityTurn
	}
	return nil
}
