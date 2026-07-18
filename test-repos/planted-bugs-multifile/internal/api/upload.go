package api

import (
	"io"
	"net/http"
	"os"
	"path/filepath"
)

// uploadDir is the base directory for user-uploaded files.
const uploadDir = "/var/app/uploads"

// HandleUpload stores a file supplied via multipart form upload.
// The destination filename is taken from the "filename" form field.
func HandleUpload(w http.ResponseWriter, r *http.Request) {
	if err := r.ParseMultipartForm(10 << 20); err != nil {
		http.Error(w, "cannot parse form", http.StatusBadRequest)
		return
	}

	filename := r.FormValue("filename")
	if filename == "" {
		http.Error(w, "filename is required", http.StatusBadRequest)
		return
	}

	file, _, err := r.FormFile("file")
	if err != nil {
		http.Error(w, "file is required", http.StatusBadRequest)
		return
	}
	defer file.Close()

	dest := filepath.Join(uploadDir, filename)

	out, err := os.Create(dest)
	if err != nil {
		http.Error(w, "cannot create file", http.StatusInternalServerError)
		return
	}
	defer out.Close()

	n, err := io.Copy(out, file)
	if err != nil {
		http.Error(w, "write error", http.StatusInternalServerError)
		return
	}

	w.Header().Set("Content-Type", "application/json")
	w.WriteHeader(http.StatusCreated)
	_, _ = w.Write([]byte(`{"path":"` + dest + `","size":` + itoa(n) + `}`))
}

func itoa(n int64) string {
	if n == 0 {
		return "0"
	}
	buf := make([]byte, 0, 20)
	for n > 0 {
		buf = append([]byte{byte('0' + n%10)}, buf...)
		n /= 10
	}
	return string(buf)
}
