-- BreakDesk 002: papéis de usuário, unidades organizacionais, dados extras de dispositivos
-- e o novo modo de sessão ("password": aceita automaticamente, liberada por senha ou aceite na tela).

CREATE TABLE org_units (
  id         uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  name       text NOT NULL CHECK (length(name) BETWEEN 1 AND 80),
  created_at timestamptz NOT NULL DEFAULT now()
);
CREATE UNIQUE INDEX org_units_name_idx ON org_units (lower(name));

-- admin: gerencia tudo · technician: atende · auditor: somente leitura (painel)
ALTER TABLE users
  ADD COLUMN role          text NOT NULL DEFAULT 'technician' CHECK (role IN ('admin','technician','auditor')),
  ADD COLUMN active        boolean NOT NULL DEFAULT true,
  ADD COLUMN unit_id       uuid REFERENCES org_units(id) ON DELETE SET NULL,
  ADD COLUMN last_login_at timestamptz;
-- Instalações existentes: o primeiro usuário cadastrado passa a ser o administrador.
UPDATE users SET role = 'admin' WHERE id = (SELECT id FROM users ORDER BY created_at, id LIMIT 1);

ALTER TABLE devices
  ADD COLUMN display_name text NOT NULL DEFAULT '',
  ADD COLUMN os_user      text NOT NULL DEFAULT '',
  ADD COLUMN unit_id      uuid REFERENCES org_units(id) ON DELETE SET NULL,
  ADD COLUMN last_ip      text;
CREATE INDEX devices_unit_idx ON devices (unit_id);

ALTER TABLE sessions DROP CONSTRAINT IF EXISTS sessions_mode_check;
UPDATE sessions SET mode = 'password' WHERE mode = 'unattended';
ALTER TABLE sessions ADD CONSTRAINT sessions_mode_check CHECK (mode IN ('attended','password'));
