-- Contact links: a member shares chosen contacts of the home (directory entries, house contacts) and the price lists of the
-- linked suppliers by an open link /c/<token>. The page and its JSON are built live from these rows; revoking answers 410.
-- Additive only.

CREATE TABLE IF NOT EXISTS contact_links (
  id          TEXT PRIMARY KEY,               -- 'cl_' + random
  token       TEXT NOT NULL UNIQUE,           -- [a-z0-9]{16}, the public part of /c/<token>
  search_id   TEXT NOT NULL REFERENCES searches(id),
  created_by  TEXT NOT NULL,                  -- users(id)
  title       TEXT,
  note        TEXT,
  sign        INTEGER NOT NULL DEFAULT 1,     -- 1 = the sender's first name and animal on the page, 0 = "Друг делится"
  status      TEXT NOT NULL DEFAULT 'active', -- active | revoked
  opens       INTEGER NOT NULL DEFAULT 0,     -- page opens, once per IP and day
  adds        INTEGER NOT NULL DEFAULT 0,     -- contacts added from it (POST /c/<token>/added)
  created_at  TEXT NOT NULL,
  revoked_at  TEXT
);
CREATE INDEX IF NOT EXISTS contact_links_search ON contact_links(search_id, created_at);

CREATE TABLE IF NOT EXISTS contact_link_items (
  id       TEXT PRIMARY KEY,                  -- 'ci_' + random
  link_id  TEXT NOT NULL REFERENCES contact_links(id),
  kind     TEXT NOT NULL,                     -- dir | house
  ref_id   TEXT NOT NULL,                     -- directory(id) | house_contacts(id)
  prices   INTEGER NOT NULL DEFAULT 1,        -- 1 = the linked supplier's price list goes too
  phone    INTEGER NOT NULL DEFAULT 1,        -- 0 = no number: name, subtitle and the note only
  consent  TEXT,                              -- asked | yes | no (a private person); NULL = not a person or not needed
  sort     INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS contact_link_items_link ON contact_link_items(link_id, sort);

ALTER TABLE directory ADD COLUMN person INTEGER; -- 1 private person, 0 business, NULL = infer (a supplier or food / bikes = business)
