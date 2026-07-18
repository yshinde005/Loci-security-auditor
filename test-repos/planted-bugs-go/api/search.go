package api

import (
	"database/sql"
	"encoding/json"
	"fmt"
	"net/http"
)

// SearchDB is the database connection used by search handlers.
var SearchDB *sql.DB

// SearchResult represents a single row returned by the search query.
type SearchResult struct {
	ID    int64  `json:"id"`
	Title string `json:"title"`
	Body  string `json:"body"`
}

// SearchHandler handles GET /search?q=<query> and returns matching articles.
// BUG: SQL injection — the query parameter `q` is interpolated into the SQL
// string using fmt.Sprintf instead of being passed as a parameterized argument.
// An attacker can supply `' OR '1'='1` to return all rows, or use UNION-based
// injection to extract data from other tables.
func SearchHandler(w http.ResponseWriter, r *http.Request) {
	q := r.URL.Query().Get("q")
	if q == "" {
		http.Error(w, "missing query parameter q", http.StatusBadRequest)
		return
	}

	// Unsafe: q is interpolated directly into the SQL string.
	query := fmt.Sprintf("SELECT id, title, body FROM articles WHERE title LIKE '%%%s%%' OR body LIKE '%%%s%%'", q, q)
	rows, err := SearchDB.Query(query)
	if err != nil {
		http.Error(w, "query error", http.StatusInternalServerError)
		return
	}
	defer rows.Close()

	var results []SearchResult
	for rows.Next() {
		var sr SearchResult
		if err := rows.Scan(&sr.ID, &sr.Title, &sr.Body); err != nil {
			continue
		}
		results = append(results, sr)
	}

	w.Header().Set("Content-Type", "application/json")
	_ = json.NewEncoder(w).Encode(results)
}
