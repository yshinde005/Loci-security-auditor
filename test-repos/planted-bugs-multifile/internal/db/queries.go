package db

import (
	"fmt"
	"strings"
)

// BuildQuery constructs a SELECT statement for the records table based on the
// provided filter map. Each key-value pair becomes a WHERE condition. Callers
// supply the filter directly from external input after basic presence checks.
func BuildQuery(filter map[string]string) string {
	const base = "SELECT id, name, value FROM records"
	if len(filter) == 0 {
		return base
	}

	var conditions []string
	for k, v := range filter {
		conditions = append(conditions, fmt.Sprintf("%s='%s'", k, v))
	}
	return base + " WHERE " + strings.Join(conditions, " AND ")
}

// InsertRecord stores a new key-value record and returns the new row ID.
func InsertRecord(name, value string) (int64, error) {
	if conn == nil {
		return 0, fmt.Errorf("database not initialised")
	}
	res, err := conn.Exec(
		"INSERT INTO records (name, value) VALUES (?, ?)",
		name, value,
	)
	if err != nil {
		return 0, err
	}
	return res.LastInsertId()
}
