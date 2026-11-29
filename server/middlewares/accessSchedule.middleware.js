const { QueryTypes } = require("sequelize");
const { db } = require("../utils/database.util");

// Horario de acceso de la plataforma CALIDAD leído de la BD (solo lectura):
//   RESTRICCION_HORARIO_PLATAFORMA  → horario de lunes a viernes, sábado y domingo.
//   EXCEPCION_HORARIO_PLATAFORMA    → personal con acceso fuera de horario (p. ej. TI).
// Se aplica DESPUÉS de identificar al usuario (sesión o login) para poder usar sus excepciones.
// Si la BD no responde se usa el horario fijo de respaldo, igual al que existía en el código.

const PLATAFORMA = process.env.HORARIO_PLATAFORMA || "CALIDAD";
const ESQUEMA = process.env.HORARIO_ESQUEMA || "SISTEMAGEST";
const CACHE_MS = 60 * 1000;
const DIAS_HABILES = ["Mon", "Tue", "Wed", "Thu", "Fri"];

const RESPALDO = {
  activa: true,
  zona: "America/Lima",
  lunVie: [7 * 60, 20 * 60],
  sabado: [8 * 60 + 30, 13 * 60],
  domingo: false,
};

const aMinutos = (hora) => {
  const m = /^(\d{1,2}):(\d{2})/.exec(String(hora || ""));
  return m ? Number(m[1]) * 60 + Number(m[2]) : null;
};
const aHora = (min) => `${String(Math.floor(min / 60)).padStart(2, "0")}:${String(min % 60).padStart(2, "0")}`;

// Día de la semana, minutos y fecha (YYYY-MM-DD) en la zona horaria de la plataforma.
const partesLocales = (date, zona) => {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zona, weekday: "short", hour: "2-digit", minute: "2-digit", hourCycle: "h23",
    year: "numeric", month: "2-digit", day: "2-digit",
  }).formatToParts(date);
  const v = (type) => parts.find((p) => p.type === type)?.value;
  return {
    dia: v("weekday"),
    minutos: Number(v("hour")) * 60 + Number(v("minute")),
    fecha: `${v("year")}-${v("month")}-${v("day")}`,
  };
};

const dentro = (min, [ini, fin]) => ini != null && fin != null && min >= ini && min < fin;
// Franja de una excepción (igual que la Intranet): fin incluido y admite cruzar la medianoche.
const dentroFranja = (min, ini, fin) => {
  if (ini == null || fin == null) return false;
  return ini <= fin ? min >= ini && min <= fin : min >= ini || min <= fin;
};

const mensajeHorario = (h) => {
  let texto = `El sistema está disponible de lunes a viernes de ${aHora(h.lunVie[0])} a ${aHora(h.lunVie[1])}`;
  texto += h.sabado[0] != null ? ` y sábados de ${aHora(h.sabado[0])} a ${aHora(h.sabado[1])}` : "";
  return `${texto} (hora Lima).`;
};

const fechaTexto = (valor) => {
  if (!valor) return null;
  if (valor instanceof Date) return valor.toISOString().slice(0, 10);
  return String(valor).slice(0, 10);
};

// Mismas reglas que la Intranet (horarioIntranet.middleware.js), que administra estas tablas:
// si un usuario tiene varias excepciones vigentes gana BLOQUEAR_ACCESO, luego
// HORARIO_PERSONALIZADO y luego SIN_RESTRICCION. FECHA_FIN vacía = sin vencimiento.
const PRIORIDAD = { BLOQUEAR_ACCESO: 3, HORARIO_PERSONALIZADO: 2, SIN_RESTRICCION: 1 };
const tipo = (e) => String(e.TIPO_EXCEPCION || "").toUpperCase();

const excepcionVigente = (excepciones, idPersonal, fecha) =>
  excepciones
    .filter((e) => {
      if (Number(e.IDPERSONAL) !== Number(idPersonal)) return false;
      const desde = fechaTexto(e.FECHA_INICIO);
      const hasta = fechaTexto(e.FECHA_FIN);
      return !(desde && fecha < desde) && !(hasta && fecha > hasta);
    })
    .sort((a, b) => (PRIORIDAD[tipo(b)] || 0) - (PRIORIDAD[tipo(a)] || 0)
      || String(fechaTexto(b.FECHA_INICIO) || "").localeCompare(String(fechaTexto(a.FECHA_INICIO) || "")))[0] || null;

/** Decisión pura (sin BD): { permitido, mensaje }. */
function evaluarHorario(horario, excepciones, idPersonal, date = new Date()) {
  if (!horario.activa) return { permitido: true, mensaje: null };
  const local = partesLocales(date, horario.zona);

  const excepcion = idPersonal ? excepcionVigente(excepciones, idPersonal, local.fecha) : null;
  if (excepcion && tipo(excepcion) === "BLOQUEAR_ACCESO") {
    return { permitido: false, mensaje: "Tu acceso no está disponible. Comunícate con tu responsable." };
  }
  if (excepcion && tipo(excepcion) === "SIN_RESTRICCION") return { permitido: true, mensaje: null };
  if (excepcion && tipo(excepcion) === "HORARIO_PERSONALIZADO") {
    // El horario personalizado reemplaza al general: fuera de su franja no entra.
    const ini = aMinutos(excepcion.HORA_INICIO);
    const fin = aMinutos(excepcion.HORA_FIN);
    if (dentroFranja(local.minutos, ini, fin)) return { permitido: true, mensaje: null };
    const franja = ini != null && fin != null ? ` Tu horario especial es de ${aHora(ini)} a ${aHora(fin)} (hora Lima).` : "";
    return { permitido: false, mensaje: `Ahora no puedes ingresar.${franja}` };
  }

  let permitido = false;
  if (DIAS_HABILES.includes(local.dia)) permitido = dentro(local.minutos, horario.lunVie);
  else if (local.dia === "Sat") permitido = dentro(local.minutos, horario.sabado);
  else if (local.dia === "Sun") permitido = horario.domingo;
  return { permitido, mensaje: permitido ? null : mensajeHorario(horario) };
}

let cache = { hasta: 0, horario: RESPALDO, excepciones: [] };

async function cargarConfiguracion() {
  if (Date.now() < cache.hasta) return cache;
  try {
    const [fila] = await db.query(
      `SELECT ID_RESTRICCION_HORARIO_PLATAFORMA AS id, ZONA_HORARIA, HORA_INICIO_LUN_VIE, HORA_FIN_LUN_VIE,
              HORA_INICIO_SABADO, HORA_FIN_SABADO, PERMITE_DOMINGO, ESTADO
       FROM ${ESQUEMA}.RESTRICCION_HORARIO_PLATAFORMA WHERE CODIGO_PLATAFORMA = :plataforma LIMIT 1`,
      { replacements: { plataforma: PLATAFORMA }, type: QueryTypes.SELECT },
    );
    // Sin fila de la plataforma → se mantiene el respaldo (no se abre el acceso por error).
    const horario = fila
      ? {
          activa: Number(fila.ESTADO) === 1,
          zona: fila.ZONA_HORARIA || "America/Lima",
          lunVie: [aMinutos(fila.HORA_INICIO_LUN_VIE), aMinutos(fila.HORA_FIN_LUN_VIE)],
          sabado: [aMinutos(fila.HORA_INICIO_SABADO), aMinutos(fila.HORA_FIN_SABADO)],
          domingo: Number(fila.PERMITE_DOMINGO) === 1,
        }
      : RESPALDO;
    const excepciones = fila
      ? await db.query(
          `SELECT IDPERSONAL, TIPO_EXCEPCION, FECHA_INICIO, FECHA_FIN, HORA_INICIO, HORA_FIN
           FROM ${ESQUEMA}.EXCEPCION_HORARIO_PLATAFORMA
           WHERE ID_RESTRICCION_HORARIO_PLATAFORMA = :id AND ESTADO = 1`,
          { replacements: { id: fila.id }, type: QueryTypes.SELECT },
        )
      : [];
    cache = { hasta: Date.now() + CACHE_MS, horario, excepciones };
  } catch (error) {
    console.error("No se pudo leer el horario de acceso; se usa el horario de respaldo:", error.message);
    cache = { hasta: Date.now() + 15 * 1000, horario: RESPALDO, excepciones: [] };
  }
  return cache;
}

/** ¿Puede entrar este usuario ahora? Usado por el login y por el middleware. */
async function verificarHorario(idPersonal, date = new Date()) {
  const { horario, excepciones } = await cargarConfiguracion();
  return evaluarHorario(horario, excepciones, idPersonal, date);
}

const respuestaFueraDeHorario = (res, mensaje) =>
  res.status(403).json({ ok: false, code: "ACCESS_OUTSIDE_SCHEDULE", message: mensaje });

// Va después de protectSession: usa req.sessionUser para las excepciones del usuario.
const enforceAccessSchedule = async (req, res, next) => {
  try {
    const { permitido, mensaje } = await verificarHorario(req.sessionUser?.IDPERSONAL);
    return permitido ? next() : respuestaFueraDeHorario(res, mensaje);
  } catch (error) {
    return next(error);
  }
};

module.exports = {
  enforceAccessSchedule,
  verificarHorario,
  evaluarHorario,
  respuestaFueraDeHorario,
  RESPALDO,
  _reiniciarCache: () => { cache = { hasta: 0, horario: RESPALDO, excepciones: [] }; },
};
