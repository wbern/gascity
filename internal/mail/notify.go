package mail

import "fmt"

// NoticePrincipal is the principal of a mail notice, the turn a notified
// recipient is asked to take after mail lands. A read, mark-read, archive or
// delete of the message withdraws a pending notice from this principal whose
// causation is that message.
const NoticePrincipal = "gc:mail"

// NotifyText is the notice a mail recipient receives from sender.
func NotifyText(sender string) string {
	return fmt.Sprintf("You have mail from %s", sender)
}
