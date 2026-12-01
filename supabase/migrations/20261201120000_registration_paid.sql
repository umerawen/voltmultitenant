-- Entry-fee tracking: staff tick a registration as paid. Only the Dota build
-- shows it for now; the column is harmless to the Valorant app.
alter table public.registrations add column if not exists paid_at timestamptz;

-- Staff already own updates (regs_staff_write). A player's own insert must not
-- be able to mark themselves paid.
drop policy if exists regs_self_insert on public.registrations;
create policy regs_self_insert on public.registrations for insert
  with check (
    community_id = auth_community_id()
    and user_id = auth.uid()
    and status = 'pending'
    and paid_at is null
    and (select users.suspension_remaining from users where users.id = auth.uid()) = 0
  );
