// Ejecuta flujos HTTP contra Express y PostgreSQL reales en una base desechable.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const { loadEnvFile } = require('node:process');
const { randomBytes, randomUUID } = require('node:crypto');
const { readFileSync } = require('node:fs');
const { spawn, spawnSync } = require('node:child_process');
const { once } = require('node:events');
const http = require('node:http');
const net = require('node:net');
const { Client } = require('pg');
const { PDFDocument } = require('pdf-lib');

try { loadEnvFile(); } catch (error) { if (error.code !== 'ENOENT') throw error; }

test('Servicio social: flujos, persistencia, permisos y concurrencia', { timeout: 120_000 }, async t => {
  const database = 'servicio_social_test_' + randomBytes(8).toString('hex');
  const password = 'Prueba-' + randomBytes(16).toString('hex');
  const sql = new Client({ host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
    user: process.env.DB_USER || 'Angel', password: process.env.DB_PASSWORD, database: 'postgres' });
  let stored;
  let server;
  let serverLog = '';
  let requests = 0;
  const sessions = {};
  const users = {};
  const emailMessages = [];
  const mockResend = http.createServer((req, res) => {
    let body = '';
    req.on('data', chunk => { body += chunk; });
    req.on('end', () => {
      if (req.url === '/emails' && req.method === 'POST') {
        try { emailMessages.push(JSON.parse(body)); } catch {}
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ id: 'msg_' + randomBytes(8).toString('hex') }));
      } else {
        res.writeHead(404).end();
      }
    });
  });
  mockResend.listen(0, '127.0.0.1');
  await once(mockResend, 'listening');
  const resendPort = mockResend.address().port;

  const listener = net.createServer();
  listener.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const port = listener.address().port;
  await new Promise(resolve => listener.close(resolve));
  const origin = 'http://localhost:' + port;
  const base = 'http://127.0.0.1:' + port + '/api';
  const env = { ...process.env, NODE_ENV: 'test', PORT: String(port), DB_NAME: database,
    SESSION_SECRET: randomBytes(48).toString('hex'), FRONTEND_URL: origin, INSTITUTIONAL_DOMAIN: 'culiacan.tecnm.mx',
    RESEND_API_KEY: 're_test_key', RESEND_BASE_URL: 'http://127.0.0.1:' + resendPort, MAIL_FROM: 'onboarding@resend.dev',
    ADMIN_ID: 'TEST_ADMIN', ADMIN_NAME: 'Administrador de prueba', ADMIN_EMAIL: 'admin@culiacan.tecnm.mx', ADMIN_PASSWORD: password };

  function script(filename, expected = 0) {
    const result = spawnSync(process.execPath, [filename], { env, encoding: 'utf8', windowsHide: true });
    assert.equal(result.status, expected, result.stderr || result.stdout);
    return result;
  }
  async function start() {
    server = spawn(process.execPath, ['dist/server.js'], { env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    server.stdout.on('data', data => { serverLog += data; });
    server.stderr.on('data', data => { serverLog += data; });
    for (let i = 0; i < 60; i++) {
      try { if ((await fetch(base + '/salud')).ok) return; } catch {}
      await new Promise(resolve => setTimeout(resolve, 100));
    }
    throw new Error('La API no inició: ' + serverLog);
  }
  async function stop() {
    if (!server || server.exitCode !== null) return;
    const exited = once(server, 'exit');
    server.kill();
    await exited;
  }
  async function request(actor, method, route, body, expected = 200, options = {}) {
    const session = sessions[actor];
    const multipart = body instanceof FormData;
    const response = await fetch(base + route, { method, headers: {
      Origin: origin, ...(session ? { Cookie: session.cookie, 'X-CSRF-Token': session.csrf } : {}),
      ...(body && !multipart ? { 'Content-Type': 'application/json' } : {}), ...options.headers,
    }, body: body ? (multipart ? body : JSON.stringify(body)) : undefined });
    requests++;
    const contentType = response.headers.get('content-type') || '';
    const result = contentType.includes('application/json') ? await response.json()
      : contentType.includes('pdf') ? Buffer.from(await response.arrayBuffer()) : await response.text();
    assert.equal(response.status, expected, method + ' ' + route + ': ' + JSON.stringify(result));
    return { result, response };
  }
  async function login(actor, key = password, identifier = actor) {
    const { response, result } = await request(null, 'POST', '/auth/login', { identificador: identifier, contrasena: key });
    sessions[actor] = { cookie: response.headers.get('set-cookie').split(';')[0], csrf: result.csrfToken };
    return response;
  }
  const pdf = await PDFDocument.create();
  pdf.addPage().drawText('Documento ficticio para prueba de integracion');
  const pdfBytes = await pdf.save();
  function fileBody(fields, bytes = pdfBytes, filename = 'prueba.pdf', type = 'application/pdf') {
    const form = new FormData();
    for (const [key, value] of Object.entries(fields)) form.set(key, String(value));
    form.set('archivo', new Blob([bytes], { type }), filename);
    return form;
  }
  const contact = { area: 'Sistemas', nombreTitular: 'Titular de prueba', puestoTitular: 'Dirección',
    nombreResponsable: 'Responsable de prueba', puestoResponsable: 'Coordinación', actividades: 'Apoyo comunitario',
    telefono: '6671234567', correo: 'contacto@culiacan.tecnm.mx', domicilio: 'Domicilio ficticio 123' };
  const program = { ...contact, nombreProyecto: 'Apoyo tecnológico', objetivo: 'Apoyar a la comunidad',
    cupo: 1, horario: 'Lunes a viernes', periodo: '2026-2' };
  let programId;
  let firstDocument;
  let certificate;
  try {
    await sql.connect();
    await sql.query('CREATE DATABASE "' + database + '"');
    stored = new Client({ host: process.env.DB_HOST || '127.0.0.1', port: Number(process.env.DB_PORT || 5432),
      user: process.env.DB_USER || 'Angel', password: process.env.DB_PASSWORD, database });
    await stored.connect();
    await t.test('migración de límites conserva los datos y detiene valores incompatibles', async () => {
      await stored.query(readFileSync('migrations/001_inicial.sql', 'utf8'));
      await stored.query('CREATE TABLE migraciones (nombre text PRIMARY KEY, aplicada_en timestamptz NOT NULL DEFAULT now())');
      await stored.query('INSERT INTO migraciones(nombre) VALUES ($1)', ['001_inicial.sql']);
      const legacy = (await stored.query(`INSERT INTO usuarios
        (identificador, nombre_completo, correo, password_hash, rol)
        VALUES ('LEGACY', $1, 'legacy@culiacan.tecnm.mx', 'sin-acceso', 'ADM') RETURNING id`, ['N'.repeat(101)])).rows[0].id;
      const rejectedName = script('dist/scripts/migrate.js', 1);
      assert.match(rejectedName.stderr, /usuarios\.nombre_completo/);
      assert.equal((await stored.query('SELECT nombre_completo FROM usuarios WHERE id = $1', [legacy])).rows[0].nombre_completo.length, 101);
      assert.equal((await stored.query(`SELECT character_maximum_length FROM information_schema.columns
        WHERE table_schema = 'public' AND table_name = 'usuarios' AND column_name = 'nombre_completo'`)).rows[0].character_maximum_length, 221);
      await stored.query('UPDATE usuarios SET nombre_completo = $1 WHERE id = $2', ['Administrador anterior', legacy]);
      await stored.query(`INSERT INTO cursos_induccion (fecha_curso, periodo, codigo_qr, creado_por)
        VALUES ('2026-11-14', '2026-3', $1, $2)`, [randomUUID(), legacy]);
      const rejectedPeriod = script('dist/scripts/migrate.js', 1);
      assert.match(rejectedPeriod.stderr, /periodos con formato invalido/);
      assert.equal((await stored.query('SELECT count(*)::int AS total FROM migraciones')).rows[0].total, 1);
      await stored.query("UPDATE cursos_induccion SET periodo = '2026-2'");
      script('dist/scripts/migrate.js');
      script('dist/scripts/migrate.js');
      const columns = (await stored.query(`SELECT table_name, column_name, character_maximum_length
        FROM information_schema.columns WHERE table_schema = 'public'
        AND ((table_name = 'usuarios' AND column_name = 'nombre_completo')
          OR (table_name IN ('programas', 'cursos_induccion') AND column_name = 'periodo'))`)).rows;
      assert.equal(columns.length, 3);
      for (const column of columns) assert.equal(column.character_maximum_length, column.column_name === 'periodo' ? 6 : 100);
      assert.equal((await stored.query('SELECT nombre_completo FROM usuarios WHERE id = $1', [legacy])).rows[0].nombre_completo, 'Administrador anterior');
      await assert.rejects(stored.query('UPDATE usuarios SET nombre_completo = $1 WHERE id = $2', ['N'.repeat(101), legacy]), { code: '22001' });
      await assert.rejects(stored.query("UPDATE cursos_induccion SET periodo = '2026-3'"), { code: '23514' });
      await stored.query('DELETE FROM cursos_induccion');
      await stored.query('DELETE FROM usuarios WHERE id = $1', [legacy]);
    });
    script('dist/scripts/admin.js');
    await start();

    await t.test('UC01: sesiones de cookies y protección CSRF/RBAC', async () => {
      await request(null, 'GET', '/auth/sesion', null, 401);
      await request(null, 'POST', '/auth/login', {}, 400);
      const response = await login('TEST_ADMIN');
      assert.match(response.headers.get('set-cookie'), /HttpOnly/i);
      assert.match(response.headers.get('set-cookie'), /SameSite=Lax/i);
      await request('TEST_ADMIN', 'POST', '/usuarios', {}, 403, { headers: { 'X-CSRF-Token': '' } });
      const { result } = await request('TEST_ADMIN', 'GET', '/auth/sesion');
      users.TEST_ADMIN = result.datos;
      assert.equal(result.datos.passwordHash, undefined);
    });
    await t.test('UC17-19: alta, unicidad y conservación del último administrador', async () => {
      await request('TEST_ADMIN', 'POST', '/usuarios', { identificador: 'EXTERNO', nombreCompleto: 'Cuenta de prueba',
        correo: 'cuenta@example.org', rol: 'ALU', contrasena: password }, 400);
      await request('TEST_ADMIN', 'POST', '/usuarios', { identificador: 'EXCESO', nombreCompleto: 'N'.repeat(101),
        correo: 'exceso@culiacan.tecnm.mx', rol: 'ALU', contrasena: password }, 400);
      for (const [rol, id] of [['ALU', 'ALU_A'], ['ALU', 'ALU_B'], ['ALU', 'ALU_C'], ['JSS', 'JSS'], ['JDV', 'JDV']]) {
        const body = { identificador: id, nombreCompleto: 'Persona de prueba ' + id,
          correo: id.toLowerCase() + '@culiacan.tecnm.mx', rol, contrasena: password };
        const { result } = await request('TEST_ADMIN', 'POST', '/usuarios', body, 201);
        users[id] = result.datos;
        await request('TEST_ADMIN', 'POST', '/usuarios', body, 409);
        await login(id);
      }
      await request('TEST_ADMIN', 'DELETE', '/usuarios/' + users.TEST_ADMIN.id, { confirmar: true }, 409);
      await request('ALU_A', 'GET', '/usuarios', null, 403);
    });
    await t.test('UC10-11: validaciones, lista atómica, alta y edición de programa', async () => {
      await request('JSS', 'POST', '/programas', { ...program, cupo: 0 }, 400);
      await request('JSS', 'POST', '/programas', { ...program, correo: 'invalido' }, 400);
      for (const cambios of [{ nombreProyecto: 'P'.repeat(101) }, { actividades: 'A'.repeat(1001) },
        { objetivo: 'O'.repeat(501) }, { periodo: '2026-10' }, { periodo: '2026-3' }, { periodo: '2026' }]) {
        await request('JSS', 'POST', '/programas', { ...program, ...cambios }, 400);
      }
      await request('ALU_A', 'GET', '/programas?periodo=2026-10', null, 400);
      await request('JSS', 'POST', '/induccion/asistencias', fileBody({ periodo: '2026-3', fechaCurso: '2026-11-14' },
        'numero_control\nALU_A\n', 'lista.csv', 'text/csv'), 400);
      const { result } = await request('JSS', 'POST', '/programas', program, 201);
      programId = result.datos.id;
      await request('ALU_A', 'POST', '/alumnos/me/seleccion', { folio: programId }, 409);
      await request('JSS', 'POST', '/induccion/asistencias', fileBody({ periodo: '2026-2', fechaCurso: '2026-11-14' },
        'numero_control\nALU_A\nNO_EXISTE\n', 'lista.csv', 'text/csv'), 400);
      await request('ALU_A', 'POST', '/alumnos/me/seleccion', { folio: programId }, 409);
      const form = () => fileBody({ periodo: '2026-2', fechaCurso: '2026-11-14' },
        'numero_control\nALU_A\nALU_B\nALU_C\n', 'lista.csv', 'text/csv');
      await request('JSS', 'POST', '/induccion/asistencias', form());
      const repeated = await request('JSS', 'POST', '/induccion/asistencias', form());
      assert.equal(repeated.result.datos.totalAsistentes, 3);
      await request('JSS', 'PUT', '/programas/' + programId, { ...program, nombreProyecto: 'Apoyo actualizado' });
    });
    await t.test('UC04: dos alumnos compiten por el último cupo sin sobreinscripción', async () => {
      const race = await Promise.all(['ALU_A', 'ALU_B'].map(actor => fetch(base + '/alumnos/me/seleccion', {
        method: 'POST', headers: { Origin: origin, Cookie: sessions[actor].cookie,
          'X-CSRF-Token': sessions[actor].csrf, 'Content-Type': 'application/json' }, body: JSON.stringify({ folio: programId }),
      })));
      requests += race.length;
      assert.deepEqual(race.map(r => r.status).sort(), [201, 409]);
      const bodies = await Promise.all(race.map(r => r.json()));
      sessions.WINNER = sessions[race[0].status === 201 ? 'ALU_A' : 'ALU_B'];
      sessions.LOSER = sessions[race[0].status === 201 ? 'ALU_B' : 'ALU_A'];
      users.WINNER = users[race[0].status === 201 ? 'ALU_A' : 'ALU_B'];
      assert.ok(bodies.some(body => body.datos));
      const { result } = await request('JSS', 'GET', '/programas/' + programId);
      assert.equal(result.datos.cupoDisponible, 0);
      await request('WINNER', 'POST', '/alumnos/me/seleccion', { folio: programId }, 409);
    });
    await t.test('UC02: perfil confirma contraseña y persiste los cambios', async () => {
      await request('WINNER', 'PUT', '/alumnos/me/perfil', { telefono: '6671234567', contrasenaActual: 'incorrecta' }, 400);
      await request('WINNER', 'PUT', '/alumnos/me/perfil', { telefono: '6671234567', contrasenaActual: password });
      await request('WINNER', 'PUT', '/alumnos/me/perfil', { nombre: 'N'.repeat(100), apellidos: '', contrasenaActual: password });
      await request('WINNER', 'PUT', '/alumnos/me/perfil', { apellidos: 'Apellido', contrasenaActual: password }, 400);
      await request('WINNER', 'PUT', '/alumnos/me/perfil', { apellidos: 'Apellido\u0001', contrasenaActual: password }, 400);
      const { result } = await request('WINNER', 'GET', '/alumnos/me/perfil');
      assert.equal(result.datos.perfil.telefono, '6671234567');
      assert.equal(result.datos.nombreCompleto, 'N'.repeat(100));
      assert.equal(result.datos.perfil.apellidos, '');
    });
    await t.test('UC05,07,12: rechazar con observaciones, corregir y aceptar propuesta', async () => {
      const proposal = { ...contact, correo: '  Contacto@Fundacion.org.mx  ', nombreEmpresa: 'Empresa ficticia' };
      await request('ALU_C', 'POST', '/alumnos/me/propuesta', { ...proposal, nombreEmpresa: 'E'.repeat(101) }, 400);
      for (const correo of ['', 'invalido', 'contacto@fundacion', 'contacto.fundacion.org', 'contacto@@fundacion.org']) {
        await request('ALU_C', 'POST', '/alumnos/me/propuesta', { ...proposal, correo }, 400);
      }
      const first = await request('ALU_C', 'POST', '/alumnos/me/propuesta', proposal, 201);
      assert.equal(first.result.datos.correo, 'contacto@fundacion.org.mx');
      await request('ALU_C', 'POST', '/alumnos/me/propuesta', proposal, 409);
      await request('JSS', 'PUT', '/propuestas/' + first.result.datos.id + '/revision', { estado: 'RECHAZADO' }, 400);
      await request('JSS', 'PUT', '/propuestas/' + first.result.datos.id + '/revision', { estado: 'RECHAZADO', observaciones: 'O'.repeat(501) }, 400);
      await request('JSS', 'PUT', '/propuestas/' + first.result.datos.id + '/revision', { estado: 'RECHAZADO', observaciones: 'Ajustar actividades' });
      const own = await request('ALU_C', 'GET', '/alumnos/me/propuesta');
      assert.equal(own.result.datos.observaciones, 'Ajustar actividades');
      assert.equal(own.result.datos.correo, 'contacto@fundacion.org.mx');
      const second = await request('ALU_C', 'POST', '/alumnos/me/propuesta',
        fileBody({ ...proposal, correo: 'responsable@gmail.com', actividades: 'Actividades corregidas' }), 201);
      assert.equal(second.result.datos.correo, 'responsable@gmail.com');
      await request('JSS', 'PUT', '/propuestas/' + second.result.datos.id + '/revision', { estado: 'ACEPTADO' });
      await request('ALU_C', 'GET', '/alumnos/me/expediente');
    });
    await t.test('UC06,08,13: PDF, permisos, rechazo, reemplazo y aprobación única', async () => {
      await request('JSS', 'PUT', '/plantillas', fileBody({ tipo: 'SOLICITUD' }));
      const template = await request('WINNER', 'GET', '/plantillas/SOLICITUD');
      assert.match(template.result.toString('ascii', 0, 5), /%PDF/);
      await request('WINNER', 'POST', '/documentos', fileBody({ tipo: 'CARTA_ACEPTACION' }, 'no es PDF'), 400);
      await request('WINNER', 'POST', '/documentos', fileBody({ tipo: 'REPORTE_BIMESTRAL', numeroReporte: 4, horas: -1 }), 400);
      const upload = await request('WINNER', 'POST', '/documentos', fileBody({ tipo: 'CARTA_ACEPTACION' }), 201);
      firstDocument = upload.result.datos.id;
      await request('LOSER', 'GET', '/documentos/' + firstDocument + '/archivo', null, 404);
      await request('JSS', 'PUT', '/documentos/' + firstDocument + '/revision', { estado: 'RECHAZADO' }, 400);
      await request('JSS', 'PUT', '/documentos/' + firstDocument + '/revision', { estado: 'RECHAZADO', observaciones: 'Corregir firma' });
      const corrected = await request('WINNER', 'POST', '/documentos', fileBody({ tipo: 'CARTA_ACEPTACION' }), 201);
      await request('JSS', 'PUT', '/documentos/' + corrected.result.datos.id + '/revision', { estado: 'ACEPTADO' });
      await request('WINNER', 'POST', '/documentos', fileBody({ tipo: 'CARTA_ACEPTACION' }), 409);
      for (const fields of [1, 2, 3].map(n => ({ tipo: 'REPORTE_BIMESTRAL', numeroReporte: n, horas: 120 }))) {
        const doc = await request('WINNER', 'POST', '/documentos', fileBody(fields), 201);
        await request('JSS', 'PUT', '/documentos/' + doc.result.datos.id + '/revision', { estado: 'ACEPTADO' });
        await request('JSS', 'PUT', '/documentos/' + doc.result.datos.id + '/revision', { estado: 'ACEPTADO' }, 409);
      }
    });
    await t.test('UC09,14-16: horas aprobadas, faltantes, CSV y constancia idempotente', async () => {
      await request('JDV', 'POST', '/constancias', { numeroControl: users.WINNER.identificador }, 409);
      const missing = await request('JSS', 'GET', '/reportes/faltantes?reporte=final');
      assert.equal(missing.result.paginacion.total, 2);
      const csv = await request('JSS', 'GET', '/reportes/faltantes?reporte=final&formato=csv');
      assert.match(csv.result, /numero_control,nombre_completo,programa,periodo/);
      const doc = await request('WINNER', 'POST', '/documentos', fileBody({ tipo: 'REPORTE_FINAL', horas: 120 }), 201);
      await request('JSS', 'PUT', '/documentos/' + doc.result.datos.id + '/revision', { estado: 'ACEPTADO' });
      const file = await request('JDV', 'GET', '/expedientes?numeroControl=' + users.WINNER.identificador);
      assert.equal(file.result.datos.expediente.avanceHoras, 480);
      assert.equal(file.result.datos.expediente.porcentajeAvance, 100);
      certificate = (await request('JDV', 'POST', '/constancias', { numeroControl: users.WINNER.identificador }, 201)).result.datos;
      const repeated = await request('JDV', 'POST', '/constancias', { numeroControl: users.WINNER.identificador });
      assert.equal(repeated.result.datos.folio, certificate.folio);
      const download = await request('JDV', 'GET', certificate.descarga.replace('/api', ''));
      assert.equal((await PDFDocument.load(download.result)).getPageCount(), 1);
    });
    await t.test('sesiones y expedientes sobreviven al reinicio de Express', async () => {
      await stop();
      await start();
      await request('WINNER', 'GET', '/auth/sesion');
      const file = await request('WINNER', 'GET', '/alumnos/me/expediente');
      assert.equal(file.result.datos.avanceHoras, 480);
      assert.equal(file.result.datos.estadoGlobal, 'TERMINADO');
    });
    await t.test('UC18-19: edición, cambio de rol, baja confirmada y reactivación', async () => {
      const body = { identificador: 'TEMPORAL', nombreCompleto: 'Cuenta temporal', correo: 'temporal@culiacan.tecnm.mx', rol: 'ALU' };
      const created = await request('TEST_ADMIN', 'POST', '/usuarios', body, 201);
      assert.ok(created.result.contrasenaInicial?.length >= 12);
      const id = created.result.datos.id;
      await login('TEMPORAL', created.result.contrasenaInicial);
      await request('TEST_ADMIN', 'PUT', '/usuarios/' + id, { ...body, rol: 'JSS' });
      await request('TEMPORAL', 'GET', '/auth/sesion', null, 401);
      await request('TEST_ADMIN', 'DELETE', '/usuarios/' + id, { confirmar: false }, 400);
      await request('TEST_ADMIN', 'DELETE', '/usuarios/' + id, { confirmar: true });
      await request(null, 'POST', '/auth/login', { identificador: 'TEMPORAL', contrasena: created.result.contrasenaInicial }, 401);
      await request('TEST_ADMIN', 'PUT', '/usuarios/' + id, { ...body, activo: true });
      await login('TEMPORAL', created.result.contrasenaInicial);
    });
    await t.test('UC03: correo real con Resend, enlace de un uso y revocación de sesiones', async () => {
      await request(null, 'POST', '/auth/recuperar', { correo: 'cuenta@example.org' }, 400);
      await request(null, 'POST', '/auth/recuperar', { correo: 'ausente@culiacan.tecnm.mx' }, 404);
      const email = 'alu_c@culiacan.tecnm.mx';
      await request(null, 'POST', '/auth/recuperar', { correo: email });
      const message = emailMessages.find(item => item.to === email || (Array.isArray(item.to) && item.to.includes(email)));
      assert.ok(message, 'Resend debe recibir la petición de correo');
      const token = message.text.match(/token=([a-f0-9]{64})/)[1];
      const newPassword = 'Nueva-' + randomBytes(16).toString('hex');
      await request(null, 'POST', '/auth/restablecer', { token, contrasena: newPassword });
      await request(null, 'POST', '/auth/restablecer', { token, contrasena: newPassword }, 400);
      await request('ALU_C', 'GET', '/auth/sesion', null, 401);
      await request(null, 'POST', '/auth/login', { identificador: 'ALU_C', contrasena: password }, 401);
      await login('ALU_C', newPassword);
    });
    await t.test('archivar conserva los expedientes y cerrar sesión elimina el acceso', async () => {
      await request('JSS', 'DELETE', '/programas/' + programId, null, 204);
      const { result } = await request('WINNER', 'GET', '/programas');
      assert.equal(result.datos.length, 0);
      await request('WINNER', 'GET', '/alumnos/me/expediente');
      await request('WINNER', 'POST', '/auth/logout', null, 204);
      await request('WINNER', 'GET', '/auth/sesion', null, 401);
    });
    t.diagnostic(requests + ' respuestas HTTP verificadas con base aislada; sin modificar ServicioSocial.');
  } finally {
    mockResend.close();
    await stop();
    await stored?.end();
    // Solo permite eliminar la base aleatoria que creó esta ejecución.
    if (/^servicio_social_test_[a-f0-9]{16}$/.test(database)) {
      await sql.query('SELECT pg_terminate_backend(pid) FROM pg_stat_activity WHERE datname = $1 AND pid <> pg_backend_pid()', [database]);
      await sql.query('DROP DATABASE IF EXISTS "' + database + '"');
    }
    await sql.end();
  }
});
