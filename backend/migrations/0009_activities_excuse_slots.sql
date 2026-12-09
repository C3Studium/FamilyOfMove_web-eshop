-- 0009 (9. 12. 2026): omluva rodiče zvlášť od značky trenéra + dny vynechané z řady podle řady.
--
-- Dřív byla omluva rodiče jen stav docházky (status = 'excused', source = 'parent'); jakmile
-- trenér dítě označil, omluva zmizela. Teď ji drží `parent_excuse` a značka trenéra ji nepřepíše:
-- „omluvený, ale přišel“ = status 'present' + parent_excuse 'excused'.
-- 'excused' = omluva včas (dává náhradu), 'excused_late' = po lhůtě makeup_hours_before.
alter table act_attendance add column if not exists parent_excuse text;
alter table act_attendance add column if not exists parent_excused_at timestamptz;
do $$ begin
  alter table act_attendance add constraint act_attendance_parent_excuse_check check (parent_excuse in ('excused','excused_late'));
exception when duplicate_object then null; end $$;
update act_attendance a
   set parent_excuse = case when (a.recorded_at at time zone 'Europe/Prague')
                                 <= (se.on_date + se.starts_time) - (coalesce((select makeup_hours_before from act_settings where id = 'fom'), 2) * interval '1 hour')
                            then 'excused' else 'excused_late' end,
       parent_excused_at = a.recorded_at
  from act_session se
 where se.id = a.session_id and a.source = 'parent' and a.status = 'excused' and a.parent_excuse is null;

-- Vynechaný den patří řadě, ne slotu: po rozdělení řady nebo úklidu prázdných slotů zůstane platit.
alter table act_session_skip add column if not exists series_id text;
update act_session_skip k set series_id = sl.series_id from act_group_slot sl where sl.id = k.slot_id and k.series_id is null;
create index if not exists act_session_skip_series_idx on act_session_skip (series_id, on_date);
