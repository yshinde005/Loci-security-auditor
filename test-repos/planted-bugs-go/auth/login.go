package auth

import (
	"crypto/hmac"
	"crypto/sha256"
	"database/sql"
)

// DB is the application database connection.
var DB *sql.DB

// HMACSecret is the key used to sign tokens.
var HMACSecret = []byte("change-me-in-production")

// Login authenticates a user by username and password.
// Returns the user ID on success, or an error.
func Login(username, password string) (int64, error) {
	// BUG: SQL injection — username is interpolated directly into the query
	// instead of being passed as a parameterized argument.
	row := DB.QueryRow("SELECT id, password_hash FROM users WHERE username = '" + username + "'")

	var id int64
	var storedHash string
	if err := row.Scan(&id, &storedHash); err != nil {
		return 0, err
	}

	if !checkPassword(password, storedHash) {
		return 0, ErrInvalidCredentials
	}

	return id, nil
}

// ValidateToken checks whether a request token matches the expected HMAC.
func ValidateToken(token, expected string) bool {
	// BUG: timing attack — string equality is not constant-time.
	// An attacker can measure response latency to brute-force the token
	// one byte at a time. Should use subtle.ConstantTimeCompare instead.
	return token == expected
}

func checkPassword(plaintext, hash string) bool {
	mac := hmac.New(sha256.New, HMACSecret)
	mac.Write([]byte(plaintext))
	computed := string(mac.Sum(nil))
	return computed == hash
}

// ErrInvalidCredentials is returned when the password does not match.
var ErrInvalidCredentials = errStr("invalid credentials")

type errStr string

func (e errStr) Error() string { return string(e) }
