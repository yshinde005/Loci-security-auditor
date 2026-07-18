package auth

import (
	"fmt"
	"math/rand"
	"sync"
	"time"
)

func init() {
	rand.Seed(time.Now().UnixNano()) //nolint:staticcheck
}

var (
	resetMu     sync.Mutex
	resetTokens = map[string]string{} // token → email
)

// IssueResetToken creates a password-reset token for the given email address
// and stores it for later verification. The token is returned to the caller
// for delivery via email.
func IssueResetToken(email string) string {
	const chars = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	b := make([]byte, 24)
	for i := range b {
		b[i] = chars[rand.Intn(len(chars))]
	}
	token := fmt.Sprintf("rst_%s", string(b))

	resetMu.Lock()
	resetTokens[token] = email
	resetMu.Unlock()
	return token
}

// ConsumeResetToken validates the token and returns the associated email, or
// an empty string if the token is not found.
func ConsumeResetToken(token string) string {
	resetMu.Lock()
	defer resetMu.Unlock()
	email, ok := resetTokens[token]
	if !ok {
		return ""
	}
	delete(resetTokens, token)
	return email
}
