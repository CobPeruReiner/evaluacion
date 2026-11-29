const test = require("node:test");
const assert = require("node:assert/strict");
const { db } = require("../utils/database.util");
const horario = require("../middlewares/accessSchedule.middleware");

const { evaluarHorario, verificarHorario, RESPALDO } = horario;

// Fila CALIDAD de RESTRICCION_HORARIO_PLATAFORMA (L-V 07:00-20:00, sábado 07:30-13:00).
const FILA = {
  id: 3, ZONA_HORARIA: "America/Lima", HORA_INICIO_LUN_VIE: "07:00:00", HORA_FIN_LUN_VIE: "20:00:00",
  HORA_INICIO_SABADO: "07:30:00", HORA_FIN_SABADO: "13:00:00", PERMITE_DOMINGO: 0, ESTADO: 1,
};
const EXCEPCIONES = [
  { IDPERSONAL: 1391, TIPO_EXCEPCION: "SIN_RESTRICCION", FECHA_INICIO: "2026-11-28", FECHA_FIN: null, HORA_INICIO: null, HORA_FIN: null },
  { IDPERSONAL: 50, TIPO_EXCEPCION: "HORARIO_PERSONALIZADO", FECHA_INICIO: "2026-11-01", FECHA_FIN: "2026-11-30", HORA_INICIO: "20:00:00", HORA_FIN: "22:00:00" },
  { IDPERSONAL: 77, TIPO_EXCEPCION: "SIN_RESTRICCION", FECHA_INICIO: "2026-11-01", FECHA_FIN: null, HORA_INICIO: null, HORA_FIN: null },
  { IDPERSONAL: 77, TIPO_EXCEPCION: "BLOQUEAR_ACCESO", FECHA_INICIO: "2026-11-01", FECHA_FIN: null, HORA_INICIO: null, HORA_FIN: null },
];

// Simula la BD: la primera consulta devuelve la restricción y la segunda las excepciones.
const conBD = async (fila, excepciones, fn, falla = false) => {
  const original = db.query;
  db.query = async (sql) => {
    if (falla) throw new Error("sin conexión");
    return /FROM \w+\.RESTRICCION_HORARIO_PLATAFORMA/.test(sql) ? (fila ? [fila] : []) : excepciones;
  };
  horario._reiniciarCache();
  try { await fn(); } finally { db.query = original; horario._reiniciarCache(); }
};

// Fechas en UTC para probar la conversión a America/Lima (UTC-5).
const SAB_0745 = new Date("2026-11-28T12:45:00Z"); // sábado 07:45 Lima
const SAB_1400 = new Date("2026-11-28T19:00:00Z"); // sábado 14:00 Lima
const LUN_0659 = new Date("2026-11-30T11:59:00Z"); // lunes 06:59 Lima
const LUN_1959 = new Date("2026-12-01T00:59:00Z"); // lunes 19:59 Lima
const MAR_2100 = new Date("2026-12-02T02:00:00Z"); // martes 1 de diciembre 21:00 Lima
const DOM_1000 = new Date("2026-11-29T15:00:00Z"); // domingo 10:00 Lima

test("usa el horario de la tabla (sábado desde 07:30, no 08:30)", async () => {
  await conBD(FILA, [], async () => {
    assert.equal((await verificarHorario(null, SAB_0745)).permitido, true);
    assert.equal((await verificarHorario(null, SAB_1400)).permitido, false);
    assert.equal((await verificarHorario(null, LUN_0659)).permitido, false);
    assert.equal((await verificarHorario(null, LUN_1959)).permitido, true);
    assert.equal((await verificarHorario(null, DOM_1000)).permitido, false);
    const { mensaje } = await verificarHorario(null, SAB_1400);
    assert.equal(mensaje, "El sistema está disponible de lunes a viernes de 07:00 a 20:00 y sábados de 07:30 a 13:00 (hora Lima).");
  });
});

test("la excepción SIN_RESTRICCION deja entrar a ese usuario a cualquier hora", async () => {
  await conBD(FILA, EXCEPCIONES, async () => {
    assert.equal((await verificarHorario(1391, SAB_1400)).permitido, true);
    assert.equal((await verificarHorario(1391, DOM_1000)).permitido, true);
    assert.equal((await verificarHorario(1848, SAB_1400)).permitido, false); // sin excepción en CALIDAD
  });
});

test("HORARIO_PERSONALIZADO reemplaza al horario general en su vigencia; BLOQUEAR_ACCESO gana", () => {
  const h = { activa: true, zona: "America/Lima", lunVie: [420, 1200], sabado: [450, 780], domingo: false };
  assert.equal(evaluarHorario(h, EXCEPCIONES, 50, MAR_2100).permitido, false); // 1 de diciembre: vencida, horario general
  assert.equal(evaluarHorario(h, EXCEPCIONES, 50, new Date("2026-11-27T02:00:00Z")).permitido, true); // jueves 26 21:00
  assert.equal(evaluarHorario(h, EXCEPCIONES, 50, new Date("2026-11-27T03:30:00Z")).permitido, false); // 22:30
  const fuera = evaluarHorario(h, EXCEPCIONES, 50, new Date("2026-11-27T15:00:00Z")); // viernes 10:00: fuera de su franja
  assert.equal(fuera.permitido, false);
  assert.equal(fuera.mensaje, "Ahora no puedes ingresar. Tu horario especial es de 20:00 a 22:00 (hora Lima).");
  const bloqueado = evaluarHorario(h, EXCEPCIONES, 77, new Date("2026-11-27T15:00:00Z")); // en horario, pero bloqueado
  assert.equal(bloqueado.permitido, false);
  assert.equal(bloqueado.mensaje, "Tu acceso no está disponible. Comunícate con tu responsable.");
  // Antes de FECHA_INICIO no aplica.
  assert.equal(evaluarHorario(h, EXCEPCIONES, 1391, new Date("2026-11-27T19:00:00Z")).permitido, true); // viernes 14:00, en horario
  assert.equal(evaluarHorario(h, EXCEPCIONES, 1391, new Date("2026-11-22T15:00:00Z")).permitido, false); // domingo 22, antes del inicio
});

test("restricción con ESTADO 0 no bloquea; sin BD se usa el horario de respaldo", async () => {
  await conBD({ ...FILA, ESTADO: 0 }, [], async () => {
    assert.equal((await verificarHorario(null, DOM_1000)).permitido, true);
  });
  await conBD(null, [], async () => {
    assert.equal((await verificarHorario(null, SAB_0745)).permitido, false); // respaldo: sábado desde 08:30
  }, true);
  assert.deepEqual(RESPALDO.sabado, [510, 780]);
});
