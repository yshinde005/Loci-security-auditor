package db

import (
	"database/sql"
	"fmt"
)

var conn *sql.DB

// Open initialises the package-level database connection using the provided DSN.
// The caller is responsible for registering an appropriate sql.Driver before calling Open.
func Open(dsn string) error {
	db, err := sql.Open("sqlite3", dsn)
	if err != nil {
		return fmt.Errorf("db open: %w", err)
	}
	conn = db
	return nil
}

// Close releases the database connection.
func Close() {
	if conn != nil {
		_ = conn.Close()
	}
}

// QueryRows executes a raw SQL query and returns the result rows.
func QueryRows(query string) (*sql.Rows, error) {
	if conn == nil {
		return nil, fmt.Errorf("database not initialised")
	}
	return conn.Query(query)
}
