-- Texty e-mailů aktivit upravené ve Studiu: {template: {subject?, text?}}.
alter table act_settings add column if not exists email_texts jsonb not null default '{}';
