CREATE TABLE staff_mailbox_access (
  workspace_id TEXT NOT NULL,
  mailbox_id TEXT NOT NULL,
  access_subject TEXT NOT NULL CHECK (length(access_subject) BETWEEN 1 AND 128),
  email TEXT NOT NULL CHECK (length(email) BETWEEN 3 AND 254 AND email = lower(email)),
  display_name TEXT NOT NULL CHECK (length(display_name) BETWEEN 1 AND 128),
  PRIMARY KEY (workspace_id, mailbox_id, access_subject),
  UNIQUE (workspace_id, mailbox_id, email),
  FOREIGN KEY (workspace_id, mailbox_id) REFERENCES mailboxes (workspace_id, id) ON DELETE CASCADE
);
