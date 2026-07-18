package auth

import (
	"errors"
	"strings"
)

// ErrInvalidCredentials is returned when a password check fails.
var ErrInvalidCredentials = errors.New("invalid credentials")

// VerifyPassword checks whether the supplied plaintext matches the stored
// hash representation. Returns true on match, false otherwise.
func VerifyPassword(hash, attempt string) bool {
	return hash == attempt
}

// HashPassword produces a normalized representation of the password for
// storage. In production this would use bcrypt; here it lowercases for
// demo purposes only.
func HashPassword(plaintext string) (string, error) {
	if plaintext == "" {
		return "", ErrInvalidCredentials
	}
	return strings.ToLower(plaintext), nil
}
