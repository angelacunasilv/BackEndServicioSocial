-- Actualiza instalaciones existentes y nuevas sin recortar los datos guardados.
DO $migracion$
DECLARE
  campo record;
  excede_limite boolean;
BEGIN
  FOR campo IN
    SELECT * FROM (VALUES
      ('usuarios', 'nombre_completo', 100),
      ('personal', 'departamento', 100),
      ('alumnos', 'nombre', 100),
      ('alumnos', 'apellidos', 100),
      ('alumnos', 'carrera', 100),
      ('alumnos', 'plan_estudios', 100),
      ('cursos_induccion', 'periodo', 6),
      ('programas', 'nombre_proyecto', 100),
      ('programas', 'area', 100),
      ('programas', 'nombre_titular', 100),
      ('programas', 'puesto_titular', 100),
      ('programas', 'nombre_responsable', 100),
      ('programas', 'puesto_responsable', 100),
      ('programas', 'actividades', 1000),
      ('programas', 'domicilio', 200),
      ('programas', 'periodo', 6),
      ('programas', 'objetivo', 500),
      ('programas', 'horario', 100),
      ('programas', 'observaciones', 500),
      ('documentos', 'observaciones', 500)
    ) AS limites(tabla, columna, maximo)
  LOOP
    EXECUTE format('SELECT EXISTS (SELECT 1 FROM %I WHERE char_length(%I) > %s)',
      campo.tabla, campo.columna, campo.maximo) INTO excede_limite;
    IF excede_limite THEN
      RAISE EXCEPTION 'No se puede reducir %.% a % caracteres: corrija primero los datos que superan el limite.',
        campo.tabla, campo.columna, campo.maximo;
    END IF;
  END LOOP;

  IF EXISTS (SELECT 1 FROM cursos_induccion WHERE periodo !~ '^[0-9]{4}-[12]$')
    OR EXISTS (SELECT 1 FROM programas WHERE periodo !~ '^[0-9]{4}-[12]$') THEN
    RAISE EXCEPTION 'Hay periodos con formato invalido. Corrijalos a AAAA-1 o AAAA-2 antes de migrar.';
  END IF;

  ALTER TABLE usuarios ALTER COLUMN nombre_completo TYPE varchar(100);
  ALTER TABLE personal ALTER COLUMN departamento TYPE varchar(100);
  ALTER TABLE alumnos
    ALTER COLUMN nombre TYPE varchar(100),
    ALTER COLUMN apellidos TYPE varchar(100),
    ALTER COLUMN carrera TYPE varchar(100),
    ALTER COLUMN plan_estudios TYPE varchar(100);
  ALTER TABLE cursos_induccion
    ALTER COLUMN periodo TYPE varchar(6),
    ADD CONSTRAINT cursos_induccion_periodo_formato CHECK (periodo ~ '^[0-9]{4}-[12]$');
  ALTER TABLE programas
    ALTER COLUMN nombre_proyecto TYPE varchar(100),
    ALTER COLUMN area TYPE varchar(100),
    ALTER COLUMN nombre_titular TYPE varchar(100),
    ALTER COLUMN puesto_titular TYPE varchar(100),
    ALTER COLUMN nombre_responsable TYPE varchar(100),
    ALTER COLUMN puesto_responsable TYPE varchar(100),
    ALTER COLUMN actividades TYPE varchar(1000),
    ALTER COLUMN domicilio TYPE varchar(200),
    ALTER COLUMN periodo TYPE varchar(6),
    ALTER COLUMN objetivo TYPE varchar(500),
    ALTER COLUMN horario TYPE varchar(100),
    ALTER COLUMN observaciones TYPE varchar(500),
    ADD CONSTRAINT programas_periodo_formato CHECK (periodo ~ '^[0-9]{4}-[12]$');
  ALTER TABLE documentos ALTER COLUMN observaciones TYPE varchar(500);
END;
$migracion$;
