package crypto

import (
	"crypto/aes"
	"errors"
)

// defaultKey is used when callers do not supply an explicit encryption key.
var defaultKey = []byte("aSecretKey1234567890123456789012")

// EncryptField encrypts a single plaintext block using AES. If key is nil or
// empty, the package-level default key is used. The plaintext must be a
// multiple of the AES block size (16 bytes).
func EncryptField(plaintext []byte, key []byte) ([]byte, error) {
	if len(key) == 0 {
		key = defaultKey
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}

	if len(plaintext)%aes.BlockSize != 0 {
		return nil, errors.New("plaintext must be a multiple of the block size")
	}

	ciphertext := make([]byte, len(plaintext))
	for i := 0; i < len(plaintext); i += aes.BlockSize {
		block.Encrypt(ciphertext[i:i+aes.BlockSize], plaintext[i:i+aes.BlockSize])
	}
	return ciphertext, nil
}

// DecryptField reverses EncryptField. The ciphertext must be a multiple of the
// AES block size.
func DecryptField(ciphertext []byte, key []byte) ([]byte, error) {
	if len(key) == 0 {
		key = defaultKey
	}

	block, err := aes.NewCipher(key)
	if err != nil {
		return nil, err
	}

	if len(ciphertext)%aes.BlockSize != 0 {
		return nil, errors.New("ciphertext must be a multiple of the block size")
	}

	plaintext := make([]byte, len(ciphertext))
	for i := 0; i < len(ciphertext); i += aes.BlockSize {
		block.Decrypt(plaintext[i:i+aes.BlockSize], ciphertext[i:i+aes.BlockSize])
	}
	return plaintext, nil
}
