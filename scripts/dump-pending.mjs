#!/usr/bin/env node
/*
 * Dumps filtered pending source texts to build/pending-dump/<language>-<type>.txt.
 * Used to prepare review batches without spending LLM calls.
 */

import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const language = process.argv[2] ?? "french";
const types = ["interface", "dialogue", "menu_entry_option"];
const perTypeLimit = Number(process.env.DUMP_LIMIT ?? 1200);
const pendingUrl = process.env.PENDING_URL;
const pendingToken = process.env.PENDING_TOKEN;

if (!pendingUrl) {
	console.error("PENDING_URL is required");
	process.exit(1);
}

const IGNORED_PREFIXES = ["<col=7f0000>", "<col=800000>", "<col=ffffff>("];
const SPANISH_LABEL = /^(Monstruo|Tipo|Rango|Completado|Puntos totales|Descripción|Dificultad|Requisitos|Recomendaciones|Tareas|Filtros|Nivel de)\s*:/i;
const NON_ENGLISH_SOURCE = /\b(você|não|uma|seu|sua|com|está|é|olá|obrigado|tudo|barco|moedas|missão|gostaria|fazer|aqui|mais|como|onde|quando|porque|isso|este|esta|também|conta|tarefa|recompensa|peixe|caixotes|saudações|kits|reparo|casco|partes|comprar|destruir|personalizar|tervetuloa|oletko|kiinnostunut|järjestämme|täällä|turnauksia|vaihtoehtoisesti|voit|omia|sinä|minä|kiitos|kaikki|tehty|velas|leme|súbito|entendo|acordo|sim|que|Botar|Hurtar|Banquear|Caminar|Configuración|Oración|Vacío|Jugar|Reportar|Pueblo|Enlaces|Gestión|Agregar|Cerrar|Reproductor|Cambiar|Oferta|Realiza|Alternar|ejecutar|guía|Diario|Asesor|actividades|abiertas|Ajustes|Intercambiar|Silenciar|Activar|Beber|Equipamiento|Inventario|Juego|Filtro|Comerciar|Emoticones|Pareja|Mostrar|amigos|Aceptar|Bucle|Comunidad|Cuenta|Llevar|cabo|Rechazar|otro|clan|Extender|Inspeccionar|Descubrir|Retirar|Ejercer|Mirar|norte|Despedir|Desactivar|Magia|Abrir|tienda|Bolsa|bonds|Continuar|Elegir|Fortaleza|gnomos|oeste|Ocultar|Recoger|Talar|Frotar|talar)\b/i;
const FRENCH_SOURCE = /\b(le|la|les|des|une|un|du|et|est|vous|votre|nous|pour|avec|dans|sur|pas|plus|que|qui|au|aux|ce|cette|ces|je|tu|il|elle|ils|elles|mon|ma|mes|ton|ta|tes|son|sa|ses|notre|nos|vos|leur|leurs|être|avoir|faire|aller|voir|bien|tout|tous|toute|toutes|aussi|mais|ou|où|donc|or|ni|car|comme|quand|comment|pourquoi|parce|merci|bonjour|salut|oui|non|peut|pouvez|voulez|souhaitez|aide|aider|objets|ensembles|maison|déplacée)\b/gi;

function readLines(file) {
	if (!existsSync(file)) {
		return [];
	}

	return readFileSync(file, "utf8").split(/\r?\n/).filter(line => line.length > 0);
}

function normalize(text) {
	return text.replace(/<[^>]*>/g, "").replace(/\s+/g, "");
}

function javaPatternToJs(source) {
	return source.replace(/\\Q([\s\S]*?)\\E/g, (_, literal) =>
		literal.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
}

function looksLikeEnglishSource(text) {
	const frenchWords = (text.match(FRENCH_SOURCE) ?? []).length;
	return !/[ÃÂ]/.test(text) && !NON_ENGLISH_SOURCE.test(text) && frenchWords < 3;
}

function looksLikeText(key) {
	return key
		.replace(/<[^>]*>/g, " ")
		.split(/\s+/)
		.some(word => word.length > 0 && word === word.toLowerCase() && /\p{L}/u.test(word));
}

function looksLikeMenuOption(key) {
	return /[A-Za-z]/.test(key) && key.length <= 200;
}

async function fetchPending(type) {
	const response = await fetch(`${pendingUrl}?limit=2000&type=${encodeURIComponent(type)}&language=${encodeURIComponent(language)}`, {
		headers: pendingToken ? { Authorization: `Bearer ${pendingToken}` } : {},
	});

	if (!response.ok) {
		throw new Error(`pending request failed: ${response.status} ${await response.text()}`);
	}

	const payload = await response.json();
	return (payload.texts ?? []).map(row => row.text).filter(text => typeof text === "string");
}

function dictionaryData(type) {
	const file = join(root, "translations", type, `${language}.txt`);
	const lines = readLines(file).filter(line => line.includes(";"));
	const known = new Set(lines.map(line => normalize(line.slice(0, line.indexOf(";")))));
	const knownValues = new Set(lines.map(line => normalize(line.slice(line.indexOf(";") + 1))));
	const annotated = new Set();
	const patterns = [];

	for (const line of lines) {
		const key = line.slice(0, line.indexOf(";"));
		const annotation = key.indexOf("<col=ffffff>(");
		if (annotation > 0) {
			annotated.add(normalize(key.slice(0, annotation)));
		}
		if (key.startsWith("re:")) {
			try {
				patterns.push(new RegExp(javaPatternToJs(key.slice(3))));
			} catch {
				// Ignore malformed legacy patterns.
			}
		}
	}

	return { known, knownValues, annotated, patterns };
}

const spanishValues = new Set(
	readLines(join(root, "translations", "interface", "spanish.txt"))
		.filter(line => line.includes(";"))
		.map(line => normalize(line.slice(line.indexOf(";") + 1)))
);

const outDir = join(root, "build", "pending-dump");
mkdirSync(outDir, { recursive: true });

for (const type of types) {
	const { known, knownValues, annotated, patterns } = dictionaryData(type);
	const texts = await fetchPending(type);
	const pending = [...new Set(texts)]
		.filter(key => key.length > 0 && !known.has(normalize(key)) && !knownValues.has(normalize(key)))
		.filter(key => !patterns.some(pattern => pattern.test(key)))
		.filter(key => !IGNORED_PREFIXES.some(prefix => key.startsWith(prefix)))
		.filter(key => !annotated.has(normalize(key)))
		.filter(key => !/[ÃÂ]/.test(key))
		.filter(key => !key.includes(";"))
		.filter(key => looksLikeEnglishSource(key))
		.filter(key => !SPANISH_LABEL.test(key))
		.filter(key => !(normalize(key).length > 12 && spanishValues.has(normalize(key))))
		.filter(type === "menu_entry_option" ? looksLikeMenuOption : looksLikeText)
		.slice(0, perTypeLimit);

	const file = join(outDir, `${language}-${type}.txt`);
	writeFileSync(file, pending.join("\n") + (pending.length > 0 ? "\n" : ""), "utf8");
	console.log(`${type}: fetched ${texts.length}, kept ${pending.length}`);
}
