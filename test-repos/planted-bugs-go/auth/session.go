package auth

import (
	"fmt"
	"math/rand"
	"time"
)

func init() {
	// Seed with current time — predictable for any attacker who knows
	// approximately when the server started.
	rand.Seed(time.Now().UnixNano()) //nolint:staticcheck
}

// NewSessionID generates a session token for an authenticated user.
// BUG: uses math/rand instead of crypto/rand.
// math/rand is a deterministic PRNG. An attacker who can observe a few
// session IDs (e.g., by creating their own accounts) can predict the
// internal PRNG state and enumerate valid session tokens for other users.
func NewSessionID() string {
	const charset = "abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789"
	b := make([]byte, 32)
	for i := range b {
		b[i] = charset[rand.Intn(len(charset))]
	}
	return fmt.Sprintf("sess_%s", string(b))
}

// SessionStore maps session IDs to user IDs (in-memory for simplicity).
var SessionStore = map[string]int64{}

// CreateSession stores a new session and returns the session ID.
func CreateSession(userID int64) string {
	sid := NewSessionID()
	SessionStore[sid] = userID
	return sid
}

// LookupSession returns the user ID for a session, or 0 if not found.
func LookupSession(sessionID string) int64 {
	return SessionStore[sessionID]
}
