CREATE TABLE IF NOT EXISTS porschik_state (
  id smallint PRIMARY KEY CHECK (id = 1),
  records jsonb NOT NULL DEFAULT '[]'::jsonb,
  profile jsonb NOT NULL DEFAULT '{}'::jsonb,
  expenses jsonb NOT NULL DEFAULT '[]'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS porschik_backups (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  type text NOT NULL CHECK (type IN ('snapshot', 'backup')),
  records jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS porschik_backups_created_at_idx
  ON porschik_backups (created_at DESC);

CREATE TABLE IF NOT EXISTS porschik_expense_snapshots (
  id text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  orders jsonb NOT NULL
);

CREATE INDEX IF NOT EXISTS porschik_expense_snapshots_created_at_idx
  ON porschik_expense_snapshots (created_at DESC);

CREATE TABLE IF NOT EXISTS porschik_audit (
  id bigserial PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now(),
  event jsonb NOT NULL
);

CREATE TABLE IF NOT EXISTS porschik_users (
  email text PRIMARY KEY,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS porschik_sessions (
  token_hash text PRIMARY KEY,
  email text NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now(),
  expires_at timestamptz NOT NULL
);

CREATE INDEX IF NOT EXISTS porschik_sessions_expires_at_idx
  ON porschik_sessions (expires_at);

CREATE TABLE IF NOT EXISTS porschik_orders (
  id text PRIMARY KEY,
  source text NOT NULL CHECK (source IN ('manual', 'barfexpress_import')),
  merchant text NOT NULL,
  merchant_normalized text NOT NULL,
  order_number text,
  order_number_normalized text,
  order_key text UNIQUE,
  order_date date NOT NULL,
  date_basis text NOT NULL CHECK (date_basis IN ('order_date', 'invoice_date', 'payment_date', 'manual')),
  currency text NOT NULL DEFAULT 'EUR',
  payment_status text NOT NULL CHECK (payment_status IN ('paid', 'unpaid', 'pending', 'unknown')),
  subtotal_cents integer NOT NULL CHECK (subtotal_cents >= 0),
  discount_cents integer NOT NULL DEFAULT 0 CHECK (discount_cents >= 0),
  delivery_cents integer NOT NULL DEFAULT 0 CHECK (delivery_cents >= 0),
  total_cents integer NOT NULL CHECK (total_cents >= 0),
  total_weight_grams integer CHECK (total_weight_grams IS NULL OR total_weight_grams > 0),
  category text NOT NULL DEFAULT 'BARF',
  description text NOT NULL DEFAULT '',
  evidence_type text,
  source_digest text,
  operation_id text UNIQUE,
  revision integer NOT NULL DEFAULT 1,
  created_at timestamptz NOT NULL DEFAULT now(),
  updated_at timestamptz NOT NULL DEFAULT now()
);

CREATE INDEX IF NOT EXISTS porschik_orders_order_date_idx
  ON porschik_orders (order_date DESC);

CREATE INDEX IF NOT EXISTS porschik_orders_merchant_norm_idx
  ON porschik_orders (merchant_normalized, order_date DESC);

CREATE TABLE IF NOT EXISTS porschik_order_items (
  id text PRIMARY KEY,
  order_id text NOT NULL REFERENCES porschik_orders(id) ON DELETE CASCADE,
  line_index integer NOT NULL CHECK (line_index >= 0),
  name text NOT NULL,
  quantity integer NOT NULL CHECK (quantity > 0),
  weight_grams integer CHECK (weight_grams IS NULL OR weight_grams > 0),
  line_total_cents integer NOT NULL CHECK (line_total_cents >= 0),
  UNIQUE (order_id, line_index)
);

CREATE TABLE IF NOT EXISTS porschik_mcp_operations (
  operation_id text PRIMARY KEY,
  operation_type text NOT NULL,
  target_key text NOT NULL,
  request_digest text NOT NULL,
  result jsonb NOT NULL,
  created_at timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS porschik_system_flags (
  key text PRIMARY KEY,
  value jsonb NOT NULL DEFAULT '{}'::jsonb,
  updated_at timestamptz NOT NULL DEFAULT now()
);

