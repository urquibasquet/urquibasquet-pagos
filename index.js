require('dotenv').config();

const { Client, LocalAuth } = require('whatsapp-web.js');
const qrcode = require('qrcode-terminal');
const Anthropic = require('@anthropic-ai/sdk');
const { google } = require('googleapis');
const schedule = require('node-schedule');
const fs = require('fs');
const express = require('express');
const cors = require('cors');

// CONFIG
const anthropic = new Anthropic({ apiKey: process.env.ANTHROPIC_API_KEY });
const MONTO_CUOTA = parseInt(process.env.MONTO_CUOTA) || 5000;
const FECHA_INICIO = new Date(2026, 5, 1);

const DATOS_TRANSFERENCIA = `*Datos para la transferencia:*\n👤 Asoc Civil Urquibasquet\n🔢 CUIT/CUIL: 30-71913330-0\n🏦 Banco Credicoop\n📋 Alias: elurqui.basquet\n💰 Monto de la cuota: $${MONTO_CUOTA.toLocaleString('es-AR')}`;

const KEYWORDS_PRESETADOS = [
  'me quiero asociar',
  'quiero ser sponsor del urquibasquet',
  'quiero comprar una remera del urqui'
];

// Consultas más naturales sobre cómo asociarse
const KEYWORDS_ASOCIACION = [
  'asociar', 'asociarme', 'asociarse', 'asociarno',
  'inscribir', 'inscribirme', 'inscribirno', 'inscribirte',
  'sumarme', 'anotarme', 'unirme',
  'cómo me uno', 'como me uno',
  'cómo entro', 'como entro',
  'quiero ser socio', 'quisiera ser socio',
  'para ser socio', 'para asociarme',
  'información para', 'info para',
  'cómo funciona', 'como funciona'
];

function esPresetado(texto) {
  return KEYWORDS_PRESETADOS.some(k => texto.includes(k));
}

function esConsultaAsociacion(texto) {
  return KEYWORDS_ASOCIACION.some(k => texto.includes(k));
}

const auth = new google.auth.GoogleAuth({
  keyFile: process.env.GOOGLE_CREDENTIALS_PATH,
  scopes: ['https://www.googleapis.com/auth/spreadsheets'],
});
const sheets = google.sheets({ version: 'v4', auth });
const SHEET_ID = process.env.GOOGLE_SHEET_ID;

const MESES = ['Enero','Febrero','Marzo','Abril','Mayo','Junio','Julio','Agosto','Septiembre','Octubre','Noviembre','Diciembre'];

// PERSISTENCIA
const SALUDADOS_FILE = './saludados.json';
const ESTADOS_FILE = './estados.json';

function cargarSaludados() {
  try { return new Set(JSON.parse(fs.readFileSync(SALUDADOS_FILE, 'utf8'))); } catch { return new Set(); }
}
function guardarSaludados(set) {
  fs.writeFileSync(SALUDADOS_FILE, JSON.stringify([...set]));
}
const saludadosYa = cargarSaludados();

function cargarEstados() {
  try { return JSON.parse(fs.readFileSync(ESTADOS_FILE, 'utf8')); } catch { return {}; }
}
function guardarEstados(estados) {
  fs.writeFileSync(ESTADOS_FILE, JSON.stringify(estados));
}
let estadosPendientes = cargarEstados();

// HELPERS
// Fecha/hora en Argentina independiente del reloj del sistema
function getDateAR() {
  const arStr = new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Buenos_Aires' });
  return new Date(arStr);
}

function getNombreHoja() {
  const d = getDateAR();
  return `${MESES[d.getMonth()]} ${d.getFullYear()}`;
}

function getMesAnio(fecha) {
  return `${MESES[fecha.getMonth()]} ${fecha.getFullYear()}`;
}

function getMesesDesdeInicio() {
  const hoy = new Date();
  const meses = [];
  let cursor = new Date(FECHA_INICIO);
  while (cursor <= hoy) {
    meses.push(getMesAnio(cursor));
    cursor.setMonth(cursor.getMonth() + 1);
  }
  return meses;
}

function getMesSiguiente(nombreMes) {
  const [mes, anio] = nombreMes.split(' ');
  const idx = MESES.indexOf(mes);
  if (idx === -1) return null;
  const fecha = new Date(parseInt(anio), idx + 1, 1);
  return getMesAnio(fecha);
}

function getUltimoDiaMes(nombreMes) {
  const [mes, anio] = nombreMes.split(' ');
  const idx = MESES.indexOf(mes);
  if (idx === -1) return null;
  const ultimoDia = new Date(parseInt(anio), idx + 1, 0);
  const dd = String(ultimoDia.getDate()).padStart(2, '0');
  const mm = String(idx + 1).padStart(2, '0');
  return `${dd}/${mm}/${anio}`;
}

function getMesDesdeString(fechaStr) {
  try {
    const partes = fechaStr.split('/');
    if (partes.length === 3) {
      const mes = parseInt(partes[1]) - 1;
      const anio = parseInt(partes[2]);
      if (!isNaN(mes) && !isNaN(anio)) return `${MESES[mes]} ${anio}`;
    }
  } catch {}
  return getNombreHoja();
}

function formatWhatsApp(numero) {
  let n = String(numero).replace(/\D/g, '');
  if (n.startsWith('0')) n = n.slice(1);
  if (!n.startsWith('54')) n = '54' + n;
  return n + '@c.us';
}

function normalizarTel(tel) {
  let n = String(tel).replace(/\D/g, '').replace(/@.*$/, '');
  if (n.startsWith('549')) n = n.slice(3);
  else if (n.startsWith('54')) n = n.slice(2);
  if (n.startsWith('0')) n = n.slice(1);
  return n;
}

function buscarSocioPorNombre(socios, nombreComprobante) {
  if (!nombreComprobante) return { socio: null, rowIndex: null };
  const nombre = nombreComprobante.toLowerCase().trim();
  const palabras = nombre.split(/\s+/).filter(p => p.length > 2);
  let mejorIdx = -1;
  let mejorScore = 0;
  socios.forEach((s, i) => {
    const nombreSocio = `${s[3]} ${s[2]}`.toLowerCase();
    let score = 0;
    for (const palabra of palabras) {
      if (nombreSocio.includes(palabra)) score++;
    }
    if (score > mejorScore) { mejorScore = score; mejorIdx = i; }
  });
  const umbral = palabras.length >= 3 ? 2 : 1;
  if (mejorScore >= umbral && mejorIdx !== -1) return { socio: socios[mejorIdx], rowIndex: mejorIdx + 2 };
  return { socio: null, rowIndex: null };
}

// SHEETS
async function getRows(hoja) {
  try {
    const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${hoja}!A2:Z` });
    return res.data.values || [];
  } catch { return []; }
}

async function asegurarHoja(nombreHoja) {
  const spreadsheet = await sheets.spreadsheets.get({ spreadsheetId: SHEET_ID });
  const hojas = spreadsheet.data.sheets.map(s => s.properties.title);
  if (!hojas.includes(nombreHoja)) {
    await sheets.spreadsheets.batchUpdate({
      spreadsheetId: SHEET_ID,
      resource: { requests: [{ addSheet: { properties: { title: nombreHoja } } }] }
    });
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `${nombreHoja}!A1:G1`,
      valueInputOption: 'USER_ENTERED',
      resource: { values: [['fecha_pago','nombre_apellido','monto','nro_transaccion','telefono_remitente','estado','timestamp_registro']] }
    });
  }
}

async function logApiUso(tipo, tokensEntrada, tokensSalida, modelo) {
  try {
    const ahora = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
    // Precios claude-opus-4-5: $3/M input, $15/M output (en USD)
    const precioEntrada = modelo.includes('opus') ? 3 : 0.3;
    const precioSalida  = modelo.includes('opus') ? 15 : 1.5;
    const costoUSD = ((tokensEntrada / 1_000_000) * precioEntrada) + ((tokensSalida / 1_000_000) * precioSalida);
    await appendRow('API_Uso', [ahora, tipo, modelo, tokensEntrada, tokensSalida, costoUSD.toFixed(6)]);
  } catch(e) { /* no interrumpir el flujo si falla el log */ }
}

async function appendRow(hoja, valores) {
  await sheets.spreadsheets.values.append({
    spreadsheetId: SHEET_ID,
    range: `${hoja}!A:Z`,
    valueInputOption: 'USER_ENTERED',
    resource: { values: [valores] }
  });
}

async function esDuplicado(nroTransaccion, hoja) {
  await asegurarHoja(hoja);
  const res = await sheets.spreadsheets.values.get({ spreadsheetId: SHEET_ID, range: `${hoja}!D:D` });
  const valores = res.data.values || [];
  return valores.some(f => f[0] === String(nroTransaccion));
}

async function marcarSaludado(rowIndex) {
  await sheets.spreadsheets.values.update({
    spreadsheetId: SHEET_ID,
    range: `Socios!J${rowIndex}`,
    valueInputOption: 'USER_ENTERED',
    resource: { values: [['si']] }
  });
}

async function guardarLid(rowIndex, lid) {
  try {
    await sheets.spreadsheets.values.update({
      spreadsheetId: SHEET_ID,
      range: `Socios!L${rowIndex}`,
      valueInputOption: 'USER_ENTERED',
      resource: { values: [[lid]] }
    });
    console.log(`LID guardado en fila ${rowIndex}: ${lid}`);
  } catch (e) {
    console.log('Error guardando lid:', e.message);
  }
}

function buscarSocio(socios, tel, messageFrom) {
  const telNorm = normalizarTel(tel);
  let idx = socios.findIndex(s => normalizarTel(s[5]) === telNorm);
  if (idx !== -1) return { socio: socios[idx], rowIndex: idx + 2 };
  idx = socios.findIndex(s => String(s[11] || '').trim() === messageFrom);
  if (idx !== -1) return { socio: socios[idx], rowIndex: idx + 2 };
  return { socio: null, rowIndex: null };
}

const lidsRegistrandose = new Set();

async function registrarLidEnErrores(messageFrom, pushname) {
  if (lidsRegistrandose.has(messageFrom)) return;
  lidsRegistrandose.add(messageFrom);
  try {
    const ahora = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
    const errores = await getRows('Errores');
    const yaRegistrado = errores.some(r => String(r[1]||'').trim() === messageFrom);
    if (!yaRegistrado) {
      await appendRow('Errores', [ahora, messageFrom, pushname || '(sin nombre)']);
      console.log(`LID registrado en Errores: ${messageFrom} | ${pushname}`);
    }
  } catch (e) {
    console.log('Error guardando LID en Errores:', e.message);
  } finally {
    lidsRegistrandose.delete(messageFrom);
  }
}

async function intentarGuardarLid(socios, tel, messageFrom, pushname) {
  if (!messageFrom.includes('@lid')) return;
  const yaGuardado = socios.findIndex(s => String(s[11]||'').trim() === messageFrom);
  if (yaGuardado !== -1) return;
  console.log(`LID sin socio: ${messageFrom}`);
  await registrarLidEnErrores(messageFrom, pushname);
}

async function registrarError(lid, nombreComprobante) {
  try {
    const ahora = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
    const errores = await getRows('Errores');
    const yaRegistrado = errores.some(r => String(r[1]||'').trim() === lid);
    if (!yaRegistrado) {
      await appendRow('Errores', [ahora, lid, nombreComprobante || '(sin nombre)']);
      console.log(`Error registrado: ${lid} | ${nombreComprobante}`);
    }
  } catch (e) {
    console.log('Error al registrar en hoja Errores:', e.message);
  }
}

async function obtenerCuotasImpagas(telefono, fechaRegistro = '') {
  let mesesDesdeInicio = getMesesDesdeInicio();
  if (fechaRegistro) {
    const partes = fechaRegistro.split('/');
    if (partes.length >= 3) {
      const mesReg = parseInt(partes[1]) - 1;
      const anioStr = partes[2] ? partes[2].split(',')[0] : '';
      const anioReg = parseInt(anioStr);
      if (!isNaN(mesReg) && !isNaN(anioReg)) {
        const fechaRegDate = new Date(anioReg, mesReg, 1);
        mesesDesdeInicio = mesesDesdeInicio.filter(m => {
          const [mes, anio] = m.split(' ');
          const idx = MESES.indexOf(mes);
          return new Date(parseInt(anio), idx, 1) >= fechaRegDate;
        });
      }
    }
  }
  const impagas = [];
  for (const mes of mesesDesdeInicio) {
    try {
      const filas = await getRows(mes);
      const pago = filas.some(r => normalizarTel(r[4]) === normalizarTel(telefono));
      if (!pago) impagas.push(mes);
    } catch {
      impagas.push(mes);
    }
  }
  return impagas;
}

async function registrarPago(datos, telefono, mesDestino, nombreSocio) {
  await asegurarHoja(mesDestino);
  const ahora = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
  const telLimpio = String(telefono).replace(/@.*$/, '').replace(/\D/g, '');
  // Si la fecha del comprobante no corresponde al mes destino, usar el último día del mes destino
  const mesDeFecha = getMesDesdeString(datos.fecha_pago);
  const fechaARegistrar = mesDeFecha !== mesDestino ? (getUltimoDiaMes(mesDestino) || datos.fecha_pago) : datos.fecha_pago;
  await appendRow(mesDestino, [
    fechaARegistrar,
    nombreSocio || datos.nombre_apellido,
    MONTO_CUOTA,
    datos.nro_transaccion,
    telLimpio,
    'registrado',
    ahora
  ]);
}

async function extraerDatos(mediaData, mimeType, intentos = 3) {
  const isPDF = mimeType === 'application/pdf';
  const content = [
    isPDF
      ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: mediaData } }
      : { type: 'image', source: { type: 'base64', media_type: mimeType, data: mediaData } },
    { type: 'text', text: `Extrae los datos del comprobante de transferencia bancaria argentina. Es valido si muestra importe transferido, destinatario y cualquier referencia de cuenta o transaccion.\nREGLAS importantes:\n- nombre_apellido: nombre del REMITENTE (quien envia). Si no aparece nombre, usa el numero de cuenta debito o "sin nombre".\n- nro_transaccion: numero de transaccion o referencia. Si no aparece, usa el numero de cuenta destino o fecha+monto como referencia.\n- monto: solo el numero entero, sin puntos ni comas ni decimales (ej: 5000 para $5.000,00)\n- es_comprobante_valido: true si hay importe y destinatario aunque falten otros campos. false SOLO si la imagen no es un comprobante de pago.\nResponde SOLO con JSON valido sin texto extra ni backticks:\n{"fecha_pago":"DD/MM/YYYY","nombre_apellido":"nombre o cuenta del remitente","monto":"numero entero","nro_transaccion":"referencia o numero","destinatario":"nombre del destinatario","es_comprobante_valido":true}` }
  ];
  for (let i = 0; i < intentos; i++) {
    try {
      const response = await anthropic.messages.create({ model: 'claude-opus-4-5', max_tokens: 500, messages: [{ role: 'user', content }] });
      await logApiUso('extraer_comprobante', response.usage?.input_tokens || 0, response.usage?.output_tokens || 0, 'claude-opus-4-5');
      const raw = response.content[0].text.replace(/```json|```/g, '').trim();
      return JSON.parse(raw);
    } catch (e) {
      console.log(`Error extrayendo datos (intento ${i+1}/${intentos}): ${e.message}`);
      if (i < intentos - 1) await new Promise(r => setTimeout(r, 15000));
      else throw e;
    }
  }
}

async function procesarNuevosSocios() {
  const respuestas = await getRows('Respuestas de formulario');
  const sociosActuales = await getRows('Socios');
  const docsExistentes = new Set(sociosActuales.map(r => String(r[1] || '').trim()));
  const waspsExistentes = new Set(sociosActuales.map(r => normalizarTel(r[5] || '')));
  let ultimoNro = sociosActuales.length;

  for (const r of respuestas) {
    const documento = String(r[1] || '').trim();
    const apellido  = String(r[2] || '').trim();
    const nombre    = String(r[3] || '').trim();
    const fechaNac  = String(r[4] || '').trim();
    const whatsapp  = String(r[5] || '').replace(/\D/g, '');
    const email     = String(r[6] || '').trim();
    const comoSe    = String(r[7] || '').trim();
    const mensaje   = String(r[8] || '').trim();

    if (!documento || !whatsapp) continue;
    if (docsExistentes.has(documento) || waspsExistentes.has(normalizarTel(whatsapp))) continue;

    ultimoNro++;
    const nroSocio = String(ultimoNro).padStart(4, '0');
    const fechaReg = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });

    await appendRow('Socios', [nroSocio, documento, apellido, nombre, fechaNac, whatsapp, email, comoSe, fechaReg, '', mensaje, '']);
    docsExistentes.add(documento);
    waspsExistentes.add(normalizarTel(whatsapp));
    console.log(`Nuevo socio: #${nroSocio} ${nombre} ${apellido}`);

    try {
      const chatId = formatWhatsApp(whatsapp);
      await client.sendMessage(chatId,
        `Hola ${nombre}! 🏀\n` +
        `*Gracias por asociarte al Urquibasquet.*\n` +
        `Te damos la bienvenida desde esta comunidad!\n\n` +
        `Tu numero de socio es: *#${nroSocio}*\n\n` +
        `Para realizar tu primera cuota societaria te compartimos los datos:\n\n` +
        DATOS_TRANSFERENCIA +
        `\n\nCada mes te vamos a avisar por aca cuando se acerque la fecha de pago. Vamos Urquibasquet! 🔥\n\n📎 *UNA VEZ QUE TRANSFERÍS, ENVIANOS EL COMPROBANTE POR ESTE CHAT PARA REGISTRAR TU PAGO. SIN EL COMPROBANTE NO PODEMOS REGISTRARLO.*`
      );
    } catch (e) {
      console.log(`No se pudo enviar bienvenida a ${whatsapp}:`, e.message);
    }
  }
}

async function enviarAvisosCuota(esRecordatorio = false) {
  const socios = await getRows('Socios');
  const hojaMes = getNombreHoja();
  const pagos = await getRows(hojaMes);
  const telefonosPagaron = new Set(pagos.map(r => normalizarTel(r[4])));

  for (const s of socios) {
    const whatsapp = String(s[5] || '').replace(/\D/g, '');
    const nombre = String(s[3] || '').trim();
    const nroSocio = String(s[0] || '').trim();
    if (!whatsapp || !nombre) continue;
    if (String(s[12]||'').trim().toLowerCase() === 'b') continue;
    if (telefonosPagaron.has(normalizarTel(whatsapp))) continue;

    try {
      const lid = String(s[11] || '').trim();
      const chatId = lid || formatWhatsApp(whatsapp);
      if (esRecordatorio) {
        await client.sendMessage(chatId,
          `Hola ${nombre}! 🏀\n` +
          `Te recordamos que todavia no registramos tu pago de la cuota de *${hojaMes}*.\n` +
          `Si ya transferiste, por favor envianos el comprobante por este medio.\n\n` +
          DATOS_TRANSFERENCIA +
          `\n\n_Si ya abonaste, ignora este mensaje._`
        );
      } else {
        await client.sendMessage(chatId,
          `Hola ${nombre}! 🏀\n` +
          `Te avisamos que ya podes abonar la cuota de *${hojaMes}*.\n` +
          `Socio #${nroSocio}\n\n` +
          DATOS_TRANSFERENCIA +
          `\n\n_Si ya abonaste, ignora este mensaje._`
        );
      }
    } catch (e) {
      console.log(`Error avisando a ${whatsapp}:`, e.message);
    }
  }
}

// SCHEDULER
schedule.scheduleJob('*/1 * * * *', procesarNuevosSocios);

// API LOCAL
const app = express();
app.use(cors());
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  if (req.method === 'OPTIONS') {
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    return res.sendStatus(204);
  }
  next();
});
app.use((req, res, next) => {
  res.setHeader('Access-Control-Allow-Private-Network', 'true');
  next();
});
app.use(express.json());

app.post('/saludar', async (req, res) => {
  try {
    const { rowIndex } = req.body;
    if (!rowIndex) return res.status(400).json({ error: 'rowIndex requerido' });
    await marcarSaludado(rowIndex);
    try {
      const socios = await getRows('Socios');
      const socio = socios[rowIndex - 2];
      if (socio) {
        const nombre = String(socio[3] || '').trim();
        const nroSocio = String(socio[0] || '').trim().padStart(4, '0');
        const whatsapp = String(socio[5] || '').replace(/\D/g, '');
        const lid = String(socio[11] || '').trim();
        const chatId = lid || formatWhatsApp(whatsapp);
        await client.sendMessage(chatId,
          `Hola ${nombre}! 🏀\n` +
          `*Gracias por asociarte al Urquibasquet.*\n` +
          `Te damos la bienvenida desde esta comunidad!\n\n` +
          `Tu numero de socio es: *#${nroSocio}*\n\n` +
          `Para realizar tu primera cuota societaria te compartimos los datos:\n\n` +
          DATOS_TRANSFERENCIA +
          `\n\nCada mes te vamos a avisar por aca cuando se acerque la fecha de pago. Vamos Urquibasquet! 🔥\n\n📎 *UNA VEZ QUE TRANSFERÍS, ENVIANOS EL COMPROBANTE POR ESTE CHAT PARA REGISTRAR TU PAGO. SIN EL COMPROBANTE NO PODEMOS REGISTRARLO.*`
        );
        console.log(`Bienvenida enviada a ${nombre} (#${nroSocio})`);
      }
    } catch (e) {
      console.log('No se pudo enviar bienvenida:', e.message);
    }
    res.json({ ok: true });
  } catch (e) {
    console.error('Error marcando saludado:', e.message);
    res.status(500).json({ error: e.message });
  }
});

app.post('/notificar', async (req, res) => {
  try {
    const { numero, mensaje } = req.body;
    await client.sendMessage(`${numero}@c.us`, mensaje);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.get('/config', async (req, res) => {
  try {
    const filas = await getRows('Config');
    const config = {};
    for (const r of filas) { if (r[0] && r[1] !== undefined) config[r[0].trim()] = r[1].trim(); }
    res.json(config);
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/config', async (req, res) => {
  try {
    const { variable, valor } = req.body;
    if (!variable) return res.status(400).json({ error: 'variable requerida' });
    const filas = await getRows('Config');
    const idx = filas.findIndex(r => String(r[0]||'').trim() === variable);
    if (idx !== -1) {
      await sheets.spreadsheets.values.update({
        spreadsheetId: SHEET_ID,
        range: `Config!B${idx + 2}`,
        valueInputOption: 'USER_ENTERED',
        resource: { values: [[valor]] }
      });
    } else {
      await appendRow('Config', [variable, valor]);
    }
    res.json({ ok: true });
  } catch (e) { res.status(500).json({ error: e.message }); }
});

app.post('/recordatorio', async (req, res) => {
  try {
    await enviarAvisosCuota(true);
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/recordatorio-individual', async (req, res) => {
  try {
    const { lid, whatsapp, nombre, meses } = req.body;
    const chatId = lid || formatWhatsApp(whatsapp);
    const mesActual = getNombreHoja();
    const mesesArray = meses.split(', ');
    const debeActual = mesesArray.includes(mesActual);
    const otrosMeses = mesesArray.filter(m => m !== mesActual);
    const textoMeses = debeActual ? `*${mesActual}*` : `*${mesesArray[0]}*`;
    const textoDeuda = otrosMeses.length > 0 ? `\n\nTe recordamos que también debés las cuotas de: *${otrosMeses.join(', ')}*` : '';
    await client.sendMessage(chatId,
      `Hola ${nombre}! 🏀\n\n` +
      `Te avisamos que ya podes abonar la cuota de ${textoMeses}.\n` +
      `Si ya transferiste, por favor envianos el comprobante por este medio.\n\n` +
      DATOS_TRANSFERENCIA +
      textoDeuda
    );
    res.json({ ok: true });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post('/comunicar', async (req, res) => {
  try {
    const { mensaje, link, imagen, destinatarios } = req.body;
    if (!mensaje && !imagen) return res.status(400).json({ error: 'Falta mensaje o imagen' });
    let texto = mensaje || '';
    if (link) texto += `\n\n${link}`;
    let enviados = 0, errores = 0;
    for (const dest of destinatarios) {
      try {
        const chatId = dest.lid || formatWhatsApp(dest.whatsapp);
        if (imagen) {
          const media = new (require('whatsapp-web.js').MessageMedia)(imagen.mimetype, imagen.data, imagen.filename || 'imagen.jpg');
          await client.sendMessage(chatId, media, { caption: texto });
        } else {
          await client.sendMessage(chatId, texto);
        }
        enviados++;
        await new Promise(r => setTimeout(r, 1000));
      } catch (e) {
        console.log(`Error enviando a ${dest.whatsapp}: ${e.message}`);
        errores++;
      }
    }
    res.json({ ok: true, enviados, errores });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.use(express.static(__dirname + '/public'));
app.get('/dashboard', (req, res) => {
  res.sendFile(__dirname + '/public/dashboard.html');
});

app.listen(3001, () => {
  console.log('API local corriendo en puerto 3001');
});

// DEDUPLICADOR DE MENSAJES
const mensajesProcesados = new Set();

// BOT
const client = new Client({
  authStrategy: new LocalAuth(),
  puppeteer: {
    executablePath: 'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    args: ['--no-sandbox']
  }
});

client.on('qr', (qr) => {
  qrcode.generate(qr, { small: true });
});

client.on('ready', async () => {
  console.log('Bot activo y esperando comprobantes...');
  await procesarNuevosSocios();
});

client.on('message', async (message) => {
  if (mensajesProcesados.has(message.id._serialized)) return;
  mensajesProcesados.add(message.id._serialized);
  setTimeout(() => mensajesProcesados.delete(message.id._serialized), 60000);

  // Ignorar mensajes propios, estados y broadcasts
  if (message.isStatus || message.fromMe) return;
  if (message.from.includes('@broadcast')) return;

  const tel = message.from.replace('@c.us', '').replace('@lid', '');
  const messageFrom = message.from;
  const textoMensaje = (message.body || '').trim().toLowerCase();
  const esMsgPresetado = esPresetado(textoMensaje);

  // RESPUESTA A CONVERSACION PENDIENTE
  if (estadosPendientes[tel] && !message.hasMedia) {
    const estado = estadosPendientes[tel];

    // Expirar estados con más de 30 minutos
    if (estado.timestamp && Date.now() - estado.timestamp > 30 * 60 * 1000) {
      console.log(`[PENDIENTE EXPIRADO] ${tel}: estado eliminado por timeout (>${Math.round((Date.now()-estado.timestamp)/60000)} min)`);
      delete estadosPendientes[tel];
      guardarEstados(estadosPendientes);
      // Continúa al flujo normal de mensajes de texto
    } else {

    const respuesta = textoMensaje;

    if (estado.paso === 'espera_mes') {
      const datos = estado.datos;
      const impagas = estado.impagas;
      const mesDelComprobante = estado.mesPago;
      const opcion = parseInt(respuesta.trim());
      const totalOpciones = Math.min(impagas.length, 3) + 1; // hasta 3 meses impagos + el del comprobante

      if (isNaN(opcion) || opcion < 1 || opcion > totalOpciones) {
        await message.reply(`Responde con un número del 1 al ${totalOpciones} según las opciones que te mandé.`);
        return;
      }

      let mesElegido;
      if (opcion <= Math.min(impagas.length, 3)) {
        mesElegido = impagas[opcion - 1];
      } else {
        mesElegido = mesDelComprobante;
      }

      delete estadosPendientes[tel];
      guardarEstados(estadosPendientes);

      await registrarPago(datos, estado.telSocio, mesElegido, datos.nombre_apellido);
      console.log(`PAGO RECIBIDO - #${estado.socioNro} ${datos.nombre_apellido} | ${mesElegido} | Nro: ${datos.nro_transaccion}`);
      await message.reply(
        `Pago registrado ✅\n\n` +
        `👤 Socio: #${estado.socioNro} ${datos.nombre_apellido}\n` +
        `📅 Mes imputado: ${mesElegido}\n` +
        `💰 Monto: $${parseInt(datos.monto).toLocaleString('es-AR')}\n` +
        `📅 Fecha de pago: ${datos.fecha_pago}\n` +
        `🔢 Nro. Transaccion: ${datos.nro_transaccion}\n\n` +
        `Gracias por apoyar a la comunidad! 🏀`
      );
      return;
    }

    if (estado.paso === 'espera_destino') {
      const datos = estado.datos;
      const cantCuotas = estado.cantCuotas;
      const impagas = estado.impagas;
      const tieneDeuda = impagas.length > 0;

      if (respuesta === 'no' || respuesta === 'solo yo') {
        if (tieneDeuda) {
          const mesesAPagar = impagas.slice(0, cantCuotas);
          for (const mes of mesesAPagar) {
            await registrarPago(datos, tel, mes, datos.nombre_apellido);
          }
          if (cantCuotas > impagas.length) {
            let ultimoMes = impagas[impagas.length - 1];
            for (let i = 0; i < cantCuotas - impagas.length; i++) {
              ultimoMes = getMesSiguiente(ultimoMes);
              if (ultimoMes) await registrarPago(datos, tel, ultimoMes, datos.nombre_apellido);
            }
          }
          await message.reply('Imputando las cuotas correctamente.. ⏳');
          await new Promise(r => setTimeout(r, 1500));
          const mesesCubiertos = impagas.slice(0, cantCuotas);
          const mesesPendientes = impagas.slice(cantCuotas);
          let msg = `Cuotas imputadas correctamente ✅\n\n👤 Socio: ${datos.nombre_apellido}\n📅 Meses cubiertos: ${mesesCubiertos.join(', ')}\n`;
          if (mesesPendientes.length > 0) msg += `⚠️ Meses pendientes: ${mesesPendientes.join(', ')}\n`;
          msg += `💰 Monto total: $${(cantCuotas * MONTO_CUOTA).toLocaleString('es-AR')}\n🔢 Nro. Transaccion: ${datos.nro_transaccion}\n\nGracias por apoyar a la comunidad! 🏀`;
          await message.reply(msg);
        } else {
          const hojaMes = getNombreHoja();
          await registrarPago(datos, tel, hojaMes, datos.nombre_apellido);
          let ultimo = hojaMes;
          const mesesCubiertos = [hojaMes];
          for (let i = 1; i < cantCuotas; i++) {
            ultimo = getMesSiguiente(ultimo);
            if (ultimo) { await registrarPago(datos, tel, ultimo, datos.nombre_apellido); mesesCubiertos.push(ultimo); }
          }
          await message.reply('Imputando las cuotas correctamente.. ⏳');
          await new Promise(r => setTimeout(r, 1500));
          await message.reply(
            `Cuotas imputadas correctamente ✅\n\n` +
            `👤 Socio: ${datos.nombre_apellido}\n` +
            `📅 Meses cubiertos: ${mesesCubiertos.join(', ')}\n` +
            `💰 Monto total: $${(cantCuotas * MONTO_CUOTA).toLocaleString('es-AR')}\n` +
            `🔢 Nro. Transaccion: ${datos.nro_transaccion}\n\n` +
            `Gracias por apoyar a la comunidad! 🏀`
          );
        }
        delete estadosPendientes[tel];
        guardarEstados(estadosPendientes);
        return;
      }

      const nombreOtro = message.body.trim();
      if (nombreOtro.length > 3) {
        const sociosLista = await getRows('Socios');
        const numerosEnRespuesta = nombreOtro.match(/\b(\d{1,4})\b/g);
        const esNroSocio = numerosEnRespuesta && numerosEnRespuesta.length > 0;
        const nroExtraido = esNroSocio ? numerosEnRespuesta[0] : null;
        const busqueda = nombreOtro.trim().toLowerCase();
        const socioOtro = esNroSocio
          ? sociosLista.find(s => parseInt(s[0]) === parseInt(nroExtraido))
          : sociosLista.find(s => {
              const nc = `${s[3]} ${s[2]}`.toLowerCase();
              const ni = `${s[2]} ${s[3]}`.toLowerCase();
              return nc.includes(busqueda) || ni.includes(busqueda) || busqueda.includes((s[3]||'').toLowerCase()) || busqueda.includes((s[2]||'').toLowerCase());
            });

        if (!socioOtro) {
          // No respondemos — no tiene sentido decirle "no encontramos a [texto aleatorio]"
          // Limpiamos el estado y dejamos que el mensaje pase al flujo normal (o quede sin respuesta)
          console.log(`[PENDIENTE SIN MATCH] ${tel}: "${nombreOtro}" no encontrado en socios. Estado limpiado.`);
          delete estadosPendientes[tel];
          guardarEstados(estadosPendientes);
          return;
        }

        const nombreCompletoOtro = `${socioOtro[3]} ${socioOtro[2]}`;
        await message.reply('Imputando las cuotas correctamente.. ⏳');

        const hojaMes = getNombreHoja();
        await registrarPago(datos, estado.telSocio || tel, hojaMes, datos.nombre_apellido);
        const cuotasParaOtro = cantCuotas - 1;
        const impagasOtro = await obtenerCuotasImpagas(normalizarTel(socioOtro[5]));
        let ultimo = hojaMes;
        const mesesOtro = [];
        if (impagasOtro.length > 0) {
          for (let i = 0; i < cuotasParaOtro; i++) {
            const mesDestino = impagasOtro[i] || getMesSiguiente(ultimo) || ultimo;
            await registrarPago(datos, String(socioOtro[5]||'').replace(/\D/g,''), mesDestino, nombreCompletoOtro);
            mesesOtro.push(mesDestino);
            ultimo = mesDestino;
          }
        } else {
          for (let i = 0; i < cuotasParaOtro; i++) {
            await registrarPago(datos, String(socioOtro[5]||'').replace(/\D/g,''), ultimo, nombreCompletoOtro);
            mesesOtro.push(ultimo);
            if (i < cuotasParaOtro - 1) ultimo = getMesSiguiente(ultimo) || ultimo;
          }
        }

        const sociosListaPag = await getRows('Socios');
        const socioPagador = sociosListaPag.find(s => normalizarTel(s[5]) === normalizarTel(tel));
        await message.reply(
          `Cuotas imputadas correctamente ✅\n\n` +
          `👤 Cuota ${hojaMes}: ${datos.nombre_apellido}${socioPagador ? ` (Socio #${socioPagador[0]})` : ''}\n` +
          `👤 Ademas cubriste la cuota ${mesesOtro.join(', ')} de: ${nombreCompletoOtro} (Socio #${socioOtro[0]})\n` +
          `💰 Monto total: $${(cantCuotas * MONTO_CUOTA).toLocaleString('es-AR')}\n\n` +
          `Gracias por apoyar a la comunidad! 🏀`
        );
        delete estadosPendientes[tel];
        guardarEstados(estadosPendientes);
        return;
      }
    }
    // Respuesta demasiado corta o incomprensible → limpiar estado silenciosamente
    console.log(`[PENDIENTE SIN MATCH] ${tel}: respuesta corta/incomprensible "${textoMensaje}". Estado limpiado.`);
    delete estadosPendientes[tel];
    guardarEstados(estadosPendientes);
    return;

    } // fin del bloque de estado no expirado
  }

  // MENSAJE DE TEXTO SIN COMPROBANTE
  if (!message.hasMedia) {
    const sociosCheck = await getRows('Socios');
    const pushname = message.pushname || message._data?.notifyName || '';
    await intentarGuardarLid(sociosCheck, tel, messageFrom, pushname);

    const esSocio = sociosCheck.some(s =>
      normalizarTel(s[5]) === normalizarTel(tel) ||
      String(s[11]||'').trim() === messageFrom
    );

    if (textoMensaje.includes('me quiero asociar') || (!esSocio && esConsultaAsociacion(textoMensaje))) {
      saludadosYa.add(tel);
      guardarSaludados(saludadosYa);
      if (esSocio) {
        await message.reply(
          `Hola! Ya sos socio del Urquibasquet. 🏀\n\n` +
          `Si queres registrar tu pago de cuota, envianos el comprobante de transferencia por este medio.\n\n` +
          DATOS_TRANSFERENCIA
        );
      } else {
        await message.reply(
          `Hola! Para asociarte al Urquibasquet completa el formulario de inscripcion:\n\n` +
          `📋 https://docs.google.com/forms/d/1APpY-qFs_trTUGcEiBi_-_B3vhUmXkxkavMJvGyhwF4/viewform\n\n` +
          `Una vez inscripto, te llegara un mensaje de bienvenida con tu numero de socio y los datos para abonar la primera cuota. 🏀`
        );
      }
      return;
    }

    if (textoMensaje.includes('quiero ser sponsor del urquibasquet')) {
      saludadosYa.add(tel);
      guardarSaludados(saludadosYa);
      await message.reply(
        `Hola! Nos alegra que quieras apoyar al Urquibasquet. 🏀\n\n` +
        `Envianos tu propuesta a:\n📧 *urquibasquet@gmail.com*\n\n` +
        `Te respondemos a la brevedad!`
      );
      return;
    }

    if (textoMensaje.includes('quiero comprar una remera del urqui')) {
      saludadosYa.add(tel);
      guardarSaludados(saludadosYa);
      await message.reply(
        `Hola! Estas son las medidas de nuestras remeras (+-2cm):\n\n` +
        `👕 *XS* — Ancho 50cm | Largo 71cm\n` +
        `👕 *S* — Ancho 53cm | Largo 73cm\n` +
        `👕 *M* — Ancho 55cm | Largo 79cm\n` +
        `👕 *L* — Ancho 59cm | Largo 81cm\n` +
        `👕 *XL* — Ancho 62cm | Largo 86cm\n` +
        `👕 *XXL* — Ancho 65cm | Largo 89cm\n\n` +
        `Para hacer tu pedido responde con el talle que queres y te damos los detalles. 🏀`
      );
      return;
    }

    // Bienvenida generica — solo si no es socio, no es presetado y no fue saludado antes
    if (!esSocio && !esMsgPresetado && !saludadosYa.has(tel)) {
      const textoOriginal = (message.body || '').trim();
      const esAutomatico = textoOriginal.length === 0 ||
        textoOriginal.includes('Elegí la opción') ||
        textoOriginal.includes('no te entendí') ||
        textoOriginal.includes('quiero ayudarte') ||
        textoOriginal.includes('Elegí');
      if (!esAutomatico) {
        saludadosYa.add(tel);
        guardarSaludados(saludadosYa);
        await message.reply(
          `Hola! Te comunicaste con el Urquibasquet. Te respondemos a la brevedad. 🏀`
        );
      }
    }
    return;
  }

  // STICKER → ignorar
  if (message.type === 'sticker') return;

  // COMPROBANTE
  let media;
  for (let i = 0; i < 3; i++) {
    try {
      media = await message.downloadMedia();
      if (media && media.mimetype) break;
      media = null;
    } catch (e) {
      console.log(`Error descargando media (intento ${i+1}/3): ${e.message}`);
      if (i < 2) await new Promise(r => setTimeout(r, 15000));
    }
  }
  if (!media || !media.mimetype) {
    console.log('media resultado:', JSON.stringify(media));
    console.log('No se pudo descargar el comprobante');
    return;
  }
  const mime = media.mimetype;
  if (!mime.startsWith('image/') && mime !== 'application/pdf') {
    await message.reply('Por favor envia una imagen o PDF del comprobante de transferencia.');
    return;
  }

  await message.reply('Procesando tu comprobante.. ⏳');

  try {
    const datos = await extraerDatos(media.data, mime);

    if (!datos.es_comprobante_valido) {
      await message.reply(`No pude leer el comprobante. Por favor envia una imagen o PDF mas claro.\n\n${DATOS_TRANSFERENCIA}`);
      return;
    }

    const hojaMes = getNombreHoja();
    const socios = await getRows('Socios');

    let { socio, rowIndex } = buscarSocio(socios, tel, messageFrom);

    if (!socio) {
      const porNombre = buscarSocioPorNombre(socios, datos.nombre_apellido);
      if (porNombre.socio) {
        socio = porNombre.socio;
        rowIndex = porNombre.rowIndex;
        console.log(`Socio encontrado por nombre: ${datos.nombre_apellido} → ${socio[3]} ${socio[2]}`);
      }
    }

    if (socio && rowIndex && messageFrom.includes('@lid') && !String(socio[11]||'').trim()) {
      await guardarLid(rowIndex, messageFrom);
      console.log(`LID guardado para ${socio[3]} ${socio[2]}: ${messageFrom}`);
    }

    if (!socio) {
      console.log(`Comprobante de no-socio: ${messageFrom} | nombre: ${datos.nombre_apellido}`);
      await registrarError(messageFrom, datos.nombre_apellido);
      await message.reply(
        `Para registrar tu pago primero necesitamos que te inscribas como socio. 📋\n` +
        `Asociate en: https://docs.google.com/forms/d/1APpY-qFs_trTUGcEiBi_-_B3vhUmXkxkavMJvGyhwF4/viewform\n` +
        `Una vez inscripto, envianos nuevamente la imagen del comprobante directamente desde tu galeria (sin reenviar).\n` +
        `Cualquier duda estamos disponibles de lunes a viernes de 9:00 a 16:00 hs. 🏀`
      );
      return;
    }

    const telAGrabar = String(socio[5]).replace(/\D/g,'');
    const montoRecibido = parseInt(datos.monto);
    const cantCuotas = Math.round(montoRecibido / MONTO_CUOTA);
    const esMultiplo = cantCuotas * MONTO_CUOTA === montoRecibido;
    const mesPago = getMesDesdeString(datos.fecha_pago);

    if (!esMultiplo) {
      await asegurarHoja(hojaMes);
      const ahora = new Date().toLocaleString('es-AR', { timeZone: 'America/Argentina/Buenos_Aires' });
      await appendRow(hojaMes, [datos.fecha_pago, datos.nombre_apellido, montoRecibido, datos.nro_transaccion, telAGrabar, 'registrado', ahora]);
      await message.reply(
        `Pago registrado, pero con una diferencia en el monto.\n\n` +
        `👤 Socio: #${socio[0]} ${datos.nombre_apellido}\n` +
        `📅 Mes: ${mesPago}\n` +
        `💰 Monto recibido: $${montoRecibido.toLocaleString('es-AR')}\n` +
        `💰 Monto esperado: $${MONTO_CUOTA.toLocaleString('es-AR')}\n` +
        `📅 Fecha de pago: ${datos.fecha_pago}\n` +
        `🔢 Nro. Transaccion: ${datos.nro_transaccion}\n\n` +
        `Por favor comunicate con la asociacion para regularizar la diferencia. Gracias! 🏀`
      );
      return;
    }

    const dup = await esDuplicado(datos.nro_transaccion, hojaMes);
    if (dup) {
      await message.reply('Este comprobante ya fue registrado anteriormente.');
      return;
    }

    if (cantCuotas === 1) {
      const fechaRegSocio1 = String(socio[8]||'').trim();
      const impagas1 = await obtenerCuotasImpagas(telAGrabar, fechaRegSocio1);
      const mesDeuda = impagas1.length > 0 ? impagas1[0] : null;

      // Si tiene deuda de un mes anterior distinto al mes del comprobante, preguntar
      if (mesDeuda && mesDeuda !== mesPago) {
        estadosPendientes[tel] = { paso: 'espera_mes', datos, cantCuotas: 1, impagas: impagas1, telSocio: telAGrabar, mesPago, socioNro: socio[0], timestamp: Date.now() };
        guardarEstados(estadosPendientes);
        const opciones = impagas1.slice(0, 3).map((m, i) => `${i+1}️⃣ *${m}*`).join('\n');
        await message.reply(
          `Recibimos tu transferencia de $${montoRecibido.toLocaleString('es-AR')} ✅\n\n` +
          `Vemos que tenes cuotas impagas anteriores. ¿A qué mes querés imputar este pago?\n\n` +
          `${opciones}\n${impagas1.length > 0 ? '' : ''}` +
          `${impagas1.length+1}️⃣ *${mesPago}* (mes del comprobante)\n\n` +
          `Respondé con el número de la opción.`
        );
        return;
      }

      await registrarPago(datos, telAGrabar, mesPago, datos.nombre_apellido);
      console.log(`PAGO RECIBIDO - #${socio[0]} ${datos.nombre_apellido} | $${montoRecibido} | ${mesPago} | Nro: ${datos.nro_transaccion}`);
      await message.reply(
        `Pago registrado ✅\n\n` +
        `👤 Socio: #${socio[0]} ${datos.nombre_apellido}\n` +
        `📅 Mes: ${mesPago}\n` +
        `💰 Monto: $${montoRecibido.toLocaleString('es-AR')}\n` +
        `📅 Fecha de pago: ${datos.fecha_pago}\n` +
        `🔢 Nro. Transaccion: ${datos.nro_transaccion}\n\n` +
        `Gracias por apoyar a la comunidad! 🏀`
      );
      return;
    }

    const fechaRegSocio = String(socio[8]||'').trim();
    const impagas = await obtenerCuotasImpagas(telAGrabar, fechaRegSocio);
    const tieneDeuda = impagas.length > 0;

    estadosPendientes[tel] = { paso: 'espera_destino', datos, cantCuotas, impagas, telSocio: telAGrabar, timestamp: Date.now() };
    guardarEstados(estadosPendientes);

    if (tieneDeuda) {
      const mesesTexto = impagas.slice(0, cantCuotas).map(m => `*${m}*`).join(', ');
      await message.reply(
        `Recibimos tu transferencia de $${montoRecibido.toLocaleString('es-AR')} (${cantCuotas} cuotas). 📋\n\n` +
        `Vemos que tenes cuotas pendientes de: ${mesesTexto}.\n\n` +
        `Estas poniendo al dia esas cuotas o estas pagando por otra persona?\n` +
        `Responde *no* si es para vos, o con el *nombre y apellido completo* o *numero de socio* de la persona si pagas por alguien mas.`
      );
    } else {
      await message.reply(
        `Recibimos tu transferencia de $${montoRecibido.toLocaleString('es-AR')} (${cantCuotas} cuotas). 📋\n\n` +
        `Estas pagando por otra persona?\n` +
        `Responde *no* si es solo para vos, o con el *nombre y apellido completo* o *numero de socio* de la persona si pagas por alguien mas.`
      );
    }

  } catch (err) {
    console.error('Error:', err);
    await message.reply('Error procesando el comprobante. Por favor intenta de nuevo.');
  }
});

client.initialize().catch(err => {
  console.log('Error inicializando cliente:', err);
  process.exit(1);
});
