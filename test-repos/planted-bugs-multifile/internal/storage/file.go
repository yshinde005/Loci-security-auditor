package storage

import (
	"bytes"
	"encoding/gob"
	"fmt"
	"os"
	"path/filepath"
)

const sessionDir = "sessions"

// Session holds the data associated with an active user session.
type Session struct {
	UserID   int64
	Username string
	Metadata any // arbitrary caller-defined payload
}

// SaveSession serialises a Session to disk under sessions/<id>.
func SaveSession(id string, sess *Session) error {
	var buf bytes.Buffer
	if err := gob.NewEncoder(&buf).Encode(sess); err != nil {
		return fmt.Errorf("encode session: %w", err)
	}
	path := filepath.Join(sessionDir, id)
	return os.WriteFile(path, buf.Bytes(), 0o600)
}

// LoadSession reads and deserialises the Session identified by id.
// Session IDs are validated for presence upstream; this function only
// checks that the file exists and decodes successfully.
func LoadSession(id string) (*Session, error) {
	path := filepath.Join(sessionDir, id)
	data, err := os.ReadFile(path)
	if err != nil {
		return nil, fmt.Errorf("read session: %w", err)
	}

	var sess Session
	if err := gob.NewDecoder(bytes.NewReader(data)).Decode(&sess); err != nil {
		return nil, fmt.Errorf("decode session: %w", err)
	}
	return &sess, nil
}
