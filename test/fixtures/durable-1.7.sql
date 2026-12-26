PRAGMA foreign_keys=OFF;
BEGIN TRANSACTION;
CREATE TABLE durable_schema (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			version INTEGER NOT NULL CHECK (version >= 0)
		) STRICT;
INSERT INTO durable_schema VALUES(1,2);
CREATE TABLE durable_metadata (
			singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
			next_id TEXT NOT NULL,
			next_seq INTEGER NOT NULL
		) STRICT;
INSERT INTO durable_metadata VALUES(1,'12',9);
CREATE TABLE record_ids (
			id INTEGER PRIMARY KEY,
			record_type TEXT NOT NULL CHECK (record_type IN ('conversation', 'entry', 'task', 'submission', 'document'))
		) STRICT;
INSERT INTO record_ids VALUES(2,'conversation');
INSERT INTO record_ids VALUES(3,'document');
INSERT INTO record_ids VALUES(4,'document');
INSERT INTO record_ids VALUES(5,'document');
INSERT INTO record_ids VALUES(6,'document');
INSERT INTO record_ids VALUES(7,'document');
INSERT INTO record_ids VALUES(8,'entry');
INSERT INTO record_ids VALUES(9,'submission');
INSERT INTO record_ids VALUES(10,'task');
INSERT INTO record_ids VALUES(11,'task');
CREATE TABLE conversations (
			id INTEGER PRIMARY KEY,
			owner_conversation_id INTEGER,
			owner_task_id INTEGER,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO conversations VALUES(2,NULL,NULL,'{"id":2}');
CREATE TABLE entries (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			head INTEGER,
			commit_seq INTEGER NOT NULL,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO entries VALUES(8,2,NULL,2,'{"kind":"history","data":"历史消息","id":8,"conversationId":2}');
CREATE TABLE submissions (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			request_id TEXT,
			status TEXT NOT NULL CHECK (status IN ('queued', 'placed', 'done', 'unanswered')),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO submissions VALUES(9,2,'"schedule:legacy:0:1000"','done','{"conversationId":2,"type":"input","requestId":"schedule:legacy:0:1000","status":"done","entry":8,"answer":8,"id":9}');
CREATE TABLE documents (
			id INTEGER PRIMARY KEY,
			kind TEXT NOT NULL,
			family INTEGER NOT NULL CHECK (family IN (0, 1)),
			key_value TEXT NOT NULL,
			scope_kind TEXT NOT NULL CHECK (scope_kind IN ('session', 'conversation', 'task')),
			owner_id INTEGER NOT NULL,
			created_at INTEGER NOT NULL,
			retired_at INTEGER,
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO documents VALUES(3,'"pi.live"',0,'""','conversation',2,1,NULL,'{"id":3,"kind":"pi.live","scope":{"kind":"conversation","conversationId":2},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(4,'"pi.inbox"',0,'""','conversation',2,1,NULL,'{"id":4,"kind":"pi.inbox","scope":{"kind":"conversation","conversationId":2},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(5,'"pi.usage"',0,'""','conversation',2,1,NULL,'{"id":5,"kind":"pi.usage","scope":{"kind":"conversation","conversationId":2},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(6,'"pi.provider"',0,'""','conversation',2,1,NULL,'{"id":6,"kind":"pi.provider","scope":{"kind":"conversation","conversationId":2},"history":"latest","fork":"initial","createdAt":1}');
INSERT INTO documents VALUES(7,'"pi.agent"',0,'""','conversation',2,1,NULL,'{"id":7,"kind":"pi.agent","scope":{"kind":"conversation","conversationId":2},"history":"rewindable","fork":"asOf","createdAt":1}');
CREATE TABLE document_revisions (
			document_id INTEGER NOT NULL,
			seq INTEGER NOT NULL,
			kind TEXT NOT NULL CHECK (kind IN ('base', 'delta')),
			version INTEGER NOT NULL,
			content TEXT NOT NULL CHECK (json_valid(content)),
			PRIMARY KEY (document_id, seq)
		) STRICT;
INSERT INTO document_revisions VALUES(3,1,'base',3,'{}');
INSERT INTO document_revisions VALUES(4,1,'base',1,'{"items":[]}');
INSERT INTO document_revisions VALUES(5,1,'base',1,'{"models":{},"tools":{}}');
INSERT INTO document_revisions VALUES(6,1,'base',1,'{"sessionId":"01a2b2b1-0c31-75e8-853f-3d0ec6881b6f"}');
INSERT INTO document_revisions VALUES(7,1,'base',1,'{}');
CREATE TABLE IF NOT EXISTS "tasks" (
			id INTEGER PRIMARY KEY,
			conversation_id INTEGER NOT NULL,
			kind TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('pending', 'running', 'waiting', 'sleeping', 'completing', 'terminal')),
			abort_requested INTEGER NOT NULL CHECK (abort_requested IN (0, 1)),
			background INTEGER NOT NULL CHECK (background IN (0, 1)),
			record TEXT NOT NULL CHECK (json_valid(record))
		) STRICT;
INSERT INTO tasks VALUES(10,2,'"bot.scheduled-prompt"','sleeping',0,1,'{"id":10,"conversationId":2,"kind":"bot.scheduled-prompt","version":1,"input":{"scheduledTaskId":"legacy"},"background":true,"abortRequested":false,"state":{"status":"sleeping","checkpoint":{"phase":"run","scheduleVersion":0,"runKey":"schedule:legacy:0:1000","scheduledFor":1000},"until":2000},"startedAt":1000}');
INSERT INTO tasks VALUES(11,2,'"bot.scheduled-prompt"','sleeping',0,1,'{"id":11,"conversationId":2,"kind":"bot.scheduled-prompt","version":1,"input":{"scheduledTaskId":"future"},"background":true,"abortRequested":false,"state":{"status":"sleeping","checkpoint":{"phase":"wait"},"until":4102444800000},"startedAt":1000}');
CREATE INDEX conversations_by_owner_conversation ON conversations (owner_conversation_id, id);
CREATE INDEX conversations_by_owner_task ON conversations (owner_task_id, id);
CREATE INDEX entries_by_conversation ON entries (conversation_id, id DESC);
CREATE INDEX entry_heads_by_conversation ON entries (conversation_id, id DESC) WHERE head IS NOT NULL;
CREATE INDEX submissions_by_request ON submissions (conversation_id, request_id);
CREATE INDEX submissions_by_conversation ON submissions (conversation_id, id);
CREATE INDEX submissions_by_status ON submissions (status, id);
CREATE INDEX documents_by_address
			ON documents (kind, scope_kind, owner_id, family, key_value, created_at DESC, retired_at);
CREATE INDEX documents_by_scope ON documents (scope_kind, owner_id, id);
CREATE INDEX documents_by_scope_kind ON documents (scope_kind, owner_id, kind, id);
CREATE INDEX document_revisions_by_kind ON document_revisions (document_id, kind, seq DESC);
CREATE INDEX tasks_by_status ON tasks (status, id);
CREATE INDEX tasks_by_conversation ON tasks (conversation_id, id);
CREATE INDEX tasks_by_kind ON tasks (kind, id);
CREATE INDEX tasks_by_abort_requested ON tasks (abort_requested, id);
CREATE INDEX tasks_by_background ON tasks (background, id);
COMMIT;
