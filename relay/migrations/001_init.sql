-- Money is stored as integer nano-USD (1e-9 USD) in BIGINT columns. See docs/adr/0001.

create table users (
  id            bigserial primary key,
  email         text not null unique,
  password_hash text not null,
  created_at    timestamptz not null default now()
);

create table sessions (
  token_hash text primary key,
  user_id    bigint not null references users(id) on delete cascade,
  expires_at timestamptz not null,
  created_at timestamptz not null default now()
);
create index sessions_user_idx on sessions(user_id);

-- One row per user. available = balance_nano - held_nano.
create table balances (
  user_id      bigint primary key references users(id) on delete cascade,
  balance_nano bigint not null default 0,
  held_nano    bigint not null default 0 check (held_nano >= 0)
);

create table api_keys (
  id                bigserial primary key,
  user_id           bigint not null references users(id) on delete cascade,
  name              text not null,
  prefix            text not null,
  last4             text not null,
  key_hash          text not null unique,
  limit_nano        bigint check (limit_nano is null or limit_nano >= 0),
  limit_reset       text check (limit_reset in ('daily', 'weekly', 'monthly')),
  window_spend_nano bigint not null default 0,
  window_started_at timestamptz not null default now(),
  total_spend_nano  bigint not null default 0,
  disabled_at       timestamptz,
  deleted_at        timestamptz,
  last_used_at      timestamptz,
  created_at        timestamptz not null default now()
);
create index api_keys_user_idx on api_keys(user_id);

create table payments (
  id           bigserial primary key,
  user_id      bigint not null references users(id) on delete cascade,
  provider     text not null,
  external_id  text unique,
  amount_cents bigint not null,
  credit_nano  bigint not null,
  fee_nano     bigint not null,
  status       text not null check (status in ('pending', 'completed', 'failed')),
  created_at   timestamptz not null default now(),
  completed_at timestamptz
);

create table processed_webhook_events (
  event_id   text primary key,
  created_at timestamptz not null default now()
);

create table ledger_entries (
  id            bigserial primary key,
  user_id       bigint not null references users(id) on delete cascade,
  amount_nano   bigint not null,
  kind          text not null check (kind in ('top_up', 'usage', 'refund', 'adjustment')),
  generation_id text,
  payment_id    bigint references payments(id),
  note          text,
  created_at    timestamptz not null default now()
);
create index ledger_entries_user_idx on ledger_entries(user_id, id desc);
create unique index ledger_entries_usage_once on ledger_entries(generation_id) where kind = 'usage';

create table authors (
  id      bigserial primary key,
  slug    text not null unique,
  name    text not null,
  website text
);

create table models (
  id                bigserial primary key,
  slug              text not null unique,
  name              text not null,
  author_id         bigint not null references authors(id),
  description       text not null default '',
  context_length    integer not null,
  input_modalities  jsonb not null default '["text"]',
  output_modalities jsonb not null default '["text"]',
  created_at        timestamptz not null default now()
);

create table providers (
  id              bigserial primary key,
  slug            text not null unique,
  name            text not null,
  adapter         text not null check (adapter in ('openai', 'anthropic', 'google')),
  base_url        text not null,
  api_key_env     text not null,
  retains_prompts boolean not null default false,
  enabled         boolean not null default true
);

-- One provider's offering of one model. Prices are nano-USD per token (request_nano per request).
create table endpoints (
  id                    bigserial primary key,
  model_id              bigint not null references models(id) on delete cascade,
  provider_id           bigint not null references providers(id) on delete cascade,
  provider_model_id     text not null,
  tag                   text not null,
  prompt_nano           bigint not null,
  completion_nano       bigint not null,
  cache_read_nano       bigint,
  cache_write_nano      bigint,
  reasoning_nano        bigint,
  request_nano          bigint not null default 0,
  context_length        integer not null,
  max_completion_tokens integer,
  supported_parameters  jsonb not null default '[]',
  quantization          text,
  enabled               boolean not null default true,
  unique (model_id, tag)
);

create table generations (
  id                 text primary key,
  user_id            bigint not null references users(id) on delete cascade,
  api_key_id         bigint not null references api_keys(id),
  requested_model    text not null,
  model_id           bigint references models(id),
  endpoint_id        bigint references endpoints(id),
  provider_slug      text,
  status             text not null check (status in ('in_progress', 'completed', 'failed', 'cancelled')),
  streamed           boolean not null,
  hold_nano          bigint not null,
  cost_nano          bigint not null default 0,
  prompt_tokens      integer not null default 0,
  completion_tokens  integer not null default 0,
  reasoning_tokens   integer not null default 0,
  cached_tokens      integer not null default 0,
  cache_write_tokens integer not null default 0,
  usage_estimated    boolean not null default false,
  finish_reason      text,
  error_code         integer,
  error_message      text,
  attempts           jsonb not null default '[]',
  ttft_ms            integer,
  latency_ms         integer,
  app_title          text,
  app_url            text,
  created_at         timestamptz not null default now(),
  completed_at       timestamptz
);
create index generations_user_idx on generations(user_id, created_at desc);
create index generations_status_idx on generations(status, created_at) where status = 'in_progress';
create index generations_endpoint_idx on generations(endpoint_id, created_at desc);
