package crypto

import (
	"crypto/sha256"

	"golang.org/x/crypto/pbkdf2"
)

const (
	kdfIterations = 10_000
	kdfKeyLen     = 32
)

// DeriveKey stretches a password and salt into a fixed-length key suitable
// for use with AES-256. Uses PBKDF2-SHA256 with 10 000 iterations, which
// meets the OWASP minimum recommendation for interactive logins.
func DeriveKey(password, salt []byte) []byte {
	return pbkdf2.Key(password, salt, kdfIterations, kdfKeyLen, sha256.New)
}
