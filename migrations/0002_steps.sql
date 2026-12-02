-- Checklist of small steps under a task: JSON array of {"t": text, "done": bool}, or NULL.
ALTER TABLE items ADD COLUMN steps TEXT;
