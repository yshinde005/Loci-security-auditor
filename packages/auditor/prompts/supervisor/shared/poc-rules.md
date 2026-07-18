# Proof-of-Concept Requirements

Every finding requires a complete, specific proof-of-concept. Placeholder values (`todo`, `tbd`, `unknown`, `n/a`) in any PoC field will force the finding to be auto-downgraded to `info / unverified` regardless of declared severity.

- **source**: The entry point where attacker-controlled data enters the system (e.g., a specific HTTP parameter, header, or file path)
- **sink**: The dangerous operation that processes the tainted data (e.g., a SQL query, file open call, subprocess invocation)
- **payload**: A concrete example input that triggers the vulnerability (e.g., `' OR 1=1 --`, `../../../etc/passwd`, a crafted JWT)
- **impact**: What an attacker can accomplish (e.g., "read arbitrary rows from users table", "RCE as the web server process")
