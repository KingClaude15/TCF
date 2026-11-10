-- Backfill EE sujet titles from Tâche 3 theme for easier list sorting/scanning.
update public.ee_sujets
set title = nullif(trim(tache3_theme), '')
where (title is null or trim(title) = '')
  and tache3_theme is not null
  and trim(tache3_theme) <> '';

comment on column public.ee_sujets.title is
  'Short display title for the sujet, typically the Tâche 3 theme (argumentative topic).';
