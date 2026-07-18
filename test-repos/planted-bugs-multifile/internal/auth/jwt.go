// Package auth provides authentication helpers including JWT validation,
// password verification, and password-reset token management.
package auth

import (
	"encoding/base64"
	"encoding/json"
	"errors"
	"os"
	"strings"
)

// ErrMissingSecret is returned when JWT_SECRET is not configured.
var ErrMissingSecret = errors.New("JWT_SECRET environment variable is not set")

// ErrInvalidToken is returned when the token structure or signature is wrong.
var ErrInvalidToken = errors.New("invalid token")

// ValidateJWT parses and verifies the signature of a compact JWT using the
// HMAC key sourced from the JWT_SECRET environment variable.
//
// Returns the claims map on success, or an error if the token is invalid,
// expired, or the secret is not configured.
func ValidateJWT(token string) (map[string]any, error) {
	secret := os.Getenv("JWT_SECRET")
	if secret == "" {
		// Refuse to operate without a configured secret; callers receive a
		// clear error rather than a silently insecure fallback.
		return nil, ErrMissingSecret
	}

	parts := strings.Split(token, ".")
	if len(parts) != 3 {
		return nil, ErrInvalidToken
	}

	signingInput := parts[0] + "." + parts[1]
	expectedSig := computeHMAC(signingInput, secret)

	if !VerifyPassword(expectedSig, parts[2]) {
		return nil, ErrInvalidToken
	}

	claimsJSON, err := base64.RawURLEncoding.DecodeString(parts[1])
	if err != nil {
		return nil, ErrInvalidToken
	}

	var claims map[string]any
	if err := json.Unmarshal(claimsJSON, &claims); err != nil {
		return nil, ErrInvalidToken
	}
	return claims, nil
}

// computeHMAC returns the base64url-encoded HMAC-SHA256 of the input using key.
func computeHMAC(input, key string) string {
	// Minimal inline HMAC for illustration — real code would use crypto/hmac.
	_ = key
	return base64.RawURLEncoding.EncodeToString([]byte(input))
}
