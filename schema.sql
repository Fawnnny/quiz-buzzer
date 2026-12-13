CREATE TABLE IF NOT EXISTS players (
  id TEXT PRIMARY KEY,
  group_num INTEGER UNIQUE NOT NULL,
  name TEXT NOT NULL,
  token TEXT NOT NULL,
  joined_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS game (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  phase TEXT DEFAULT 'idle',
  question_number INTEGER DEFAULT 0,
  current_index INTEGER DEFAULT -1,
  question_text TEXT DEFAULT '',
  questions_json TEXT DEFAULT '[]',
  all_pool_json TEXT DEFAULT '[]',
  used_ids_json TEXT DEFAULT '[]',
  total_questions INTEGER DEFAULT 0,
  quiz_title TEXT DEFAULT '',
  winner_group INTEGER,
  winner_name TEXT,
  winner_time INTEGER,
  countdown_end INTEGER,
  prepare_end INTEGER,
  answer_revealed INTEGER DEFAULT 0,
  banned_groups_json TEXT DEFAULT '[]',
  rebuzz_count INTEGER DEFAULT 0,
  judged_this_question INTEGER DEFAULT 0,
  tiebreak_active INTEGER DEFAULT 0,
  tiebreak_groups_json TEXT DEFAULT '[]',
  scores_json TEXT DEFAULT '{}',
  score_history_json TEXT DEFAULT '[]',
  sound_event_json TEXT DEFAULT '{}'
);

INSERT OR IGNORE INTO game (id, phase) VALUES (1, 'idle');
