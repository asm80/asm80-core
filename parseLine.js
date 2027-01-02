import { btoax, atobx } from "./utils/base64escaped.js";
import { Parser } from "./expression-parser.js";
import { errKind } from "./errkind.js";

/**
 * Vrátí číslo řádku včetně informace o includovaném souboru
 * @param {Object} s - Řádek s případnými atributy includedFile a numline
 * @returns {string|number} Číslo řádku nebo kombinace soubor/řádek
 */
const includedLineNumber = (s) => {
    if (!s.includedFile) return s.numline;
    return s.includedFileAtLine + "__" + s.numline;
  }

/**
 * Parsuje jeden řádek assemblerového zdrojového kódu do tokenizované struktury
 * @param {Object} s - Objekt s atributem line (řetězec řádku) a dalšími metadaty
 * @param {Object} macros - Objekt s definovanými makry
 * @param {Object} opts - Možnosti assembleru (stopFlag, olds, assembler, ...)
 * @returns {Object} Tokenizovaný řádek s rozpoznanými poli (label, opcode, params, ...)
 * @throws {Object} Pokud dojde k chybě v syntaxi nebo neznámé instrukci
 */
const parseLineCore = (s, macros, opts = {stopFlag:null, olds:null, assembler:null}) => {
    let t = s.line;
    let ll;

    //anonymous labels
    //format: : label
    ll = t.match(/^\s*:\s*(.*)/);
    if (ll) {
      s.anonymousLabel = "anon__" + includedLineNumber(s);
      t = ll[1];
    }

    //console.log(s, ll)
    //labels
    //format: label:
    ll = t.match(/^\s*(\@{0,1}[a-zA-Z0-9-_][a-zA-Z0-9-_.]*):\s*(.*)/);
    //console.log(t, ll)
    if (ll) {
      s.label = ll[1].toUpperCase();
      t = ll[2];
    }

    //anonymous labels
    //format: : label

    ll = t.match(/^\s*:\s*(.*)/);
    //console.log(s, ll)
    if (ll) {
      s.label = "__@anon" + s.numline;
      t = ll[2];
    }


    s._dp = 0;
    s.params = [];

    // Legacy origin syntax: * = expr
    const starOrigin = t.match(/^\s*\*\s*=(.*)/);
    if (starOrigin) {
      t = "ORG " + starOrigin[1];
    }

    //special EQU format as "label = value"
    let oo = t.match(/^\s*(\=)\s*(.*)/);
    if (oo) {
      s.opcode = oo[1].toUpperCase();
      t = oo[2];
    } else {
      oo = t.match(/^\s*([\.a-zA-Z0-9-_]+)\s*(.*)/);
      //console.log("2",oo,t)
      if (oo) {
        s.opcode = oo[1].toUpperCase();
        t = oo[2];
      }
    }
    /*
    oo = t.match(/^\s*(:\=)\s*(.*)/);
    if (oo) {
      s.opcode = "=";
      t = oo[2];
    }
*/
    if (t) {
      //param grouping by {}
      //try {
      //console.log(t)
      while (t.match(/\"(.*?)\"/g)) {
        t = t.replace(/\"(.*?)\"/g, (n) => "00ss" + btoax(n) + "!");
      }

      const singleQuoted = /'((?:[^'\n\r]|'')*)'/g;
      while (t.match(singleQuoted)) {
        //console.log(t)
        t = t.replace(singleQuoted, (n, content) => "00ss" + btoax('"' + content.replace(/''/g, "'") + '"') + "!");
      }

      while (t.match(/\{(.*?)\}/g)) {
        t = t.replace(/\{(.*?)\}/g, (n) => "00bb" + btoax(n.substr(1, n.length - 2)));
      }
      //} catch(e) {
      // console.log(e,t)
      //}
      //semicolon fix — strings already encoded as 00ss…! above; these guards are dead code
      /* c8 ignore next 6 */
      while (t.match(/"(.*?);(.*?)"/g)) {
        t = t.replace(/"(.*?);(.*?)"/g, '"$1§$2"');
      }
      while (t.match(/'(.*?);(.*?)'/g)) {
        t = t.replace(/'(.*?);(.*?)'/g, '"$1§$2"');
      }

      let pp = t.match(/^\s*([^;]*)(.*)/);
      if (pp && pp[1].length) {
        s.paramstring = pp[1];

        //sane strings — strings already encoded as 00ss…! above; these guards are dead code
        let ppc = pp[1];
        /* c8 ignore next 6 */
        while (ppc.match(/"(.*?),(.*?)"/g)) {
          ppc = ppc.replace(/"(.*?),(.*?)"/g, '"$1€$2"');
        }
        while (ppc.match(/'(.*?),(.*?)'/g)) {
          ppc = ppc.replace(/'(.*?),(.*?)'/g, '"$1€$2"');
        }

        let n = ppc.match(/([0-9]+)\s*DUP\s*\((.*)\)/i);
        if (n) {
          let dup = parseInt(n[1]);
          let nln = "";
          for (let i = 0; i < dup; i++) {
            nln += n[2] + ",";
          }
          ppc = nln.substring(0, nln.length - 1);
          //console.log(ppc);
        }

        let px = ppc.split(/\s*,\s*/);
        s.params = px.map((ppc) => {
          let p = (ppc.replace(/€/g, ",").replace(/§/g, ";")).trim();
          p = p.replace(/00ss(.*?)\!/g, (n) => atobx(n.substr(4, n.length - 5)));
          return p;
        });

        //console.log(s)
        t = pp[2].replace(/§/g, ";");
      }
    }

    //console.log("SSS",s)
    if (t) {
      let rr = t.match(/^\s*;*(.*)/);
      if (rr) {
        s.remark = rr[1].replace(/00ss(.*?)\!/g, (n) => atobx(n.substr(4, n.length - 5)));
        if (!s.remark) {
          s.remark = " ";
        }
        t = "";
      }
    }
    s.notparsed = t;

    //pokus s opts
    //console.log("ZDECH", s)
    if (s.opcode === "ORG") {
      s.opcode = ".ORG";
    }
    if (s.opcode === ".ERROR") {
      s.paramstring = s.paramstring.replace(/00ss(.*?)\!/g, (n) => atobx(n.substr(4, n.length - 5)));
      return s;
      //console.log(stopFlag,olds,vars)
      //throw { "msg": s.paramstring.replace(/00ss(.*?)\!/g, function (n) { return atobx(n.substr(4, n.length - 5)) }), "s":s};
    }
    if (s.opcode === ".OUT") {
      s.opcode = ".PRINT";
    }
    if (s.opcode === ".EQU") {
      s.opcode = "EQU";
    }
    if (s.opcode === ".FILL") {
      s.opcode = "FILL";
    }
    if (s.opcode === ".ORG") {
        return s;

        // obsolete - evaluate origin has been suppressed
        /*
      try {
        //				s.addr = Parser.evaluate(s.paramstring);
        return s;
      } catch (e) {
        throw {
          msg: e.msg,
          s: s
        };
      }
      */
    }

    if (s.opcode === "DEFB") {
      s.opcode = "DB";
      return s;
    }
    if (s.opcode === ".BYTE") {
      s.opcode = "DB";
      return s;
    }
    if (s.opcode === ".DB") {
      s.opcode = "DB";
      return s;
    }
    if (s.opcode === ".WORD") {
      s.opcode = "DW";
      return s;
    }
    if (s.opcode === ".DW") {
      s.opcode = "DW";
      return s;
    }
    if (s.opcode === "DEFW") {
      s.opcode = "DW";
      return s;
    }
    if (s.opcode === ".DD") {
      s.opcode = "DD";
      return s;
    }
    if (s.opcode === ".DF") {
      s.opcode = "DF";
      return s;
    }
    if (s.opcode === ".DFZXS") {
      s.opcode = "DFZXS";
      return s;
    }
    if (s.opcode === ".DFF") {
      s.opcode = "DFF";
      return s;
    }
    if (s.opcode === "DEFS") {
      s.opcode = "DS";
      return s;
    }
    if (s.opcode === ".RES") {
      s.opcode = "DS";
      return s;
    }
    if (s.opcode === "DEFM") {
      // A quoted operand defines message bytes; a numeric operand retains the DS alias.
      const first = s.params && s.params[0];
      s.opcode = first && (first[0] === '"' || first[0] === "'") ? "DB" : "DS";
      return s;
    }
    if (s.opcode === ".DS") {
      s.opcode = "DS";
      return s;
    }

    if (s.opcode === ".ALIGN") {
      s.opcode = "ALIGN";
      return s;
    }

    if (s.opcode === ".IFN") {
        s.opcode = "IFN";
        return s;
    }

    if (s.opcode === ".IFNDEF") {
        s.opcode = "IFNDEF";
        return s;
    }

    if (s.opcode === ".IFDEF") {
        s.opcode = "IFDEF";
        return s;
    }

     if (s.opcode === ".IF") {
      s.opcode = "IF";
      return s;
    }
    
    if (s.opcode === ".ELSE") {
      s.opcode = "ELSE";
      return s;
    }
    if (s.opcode === ".ENDIF") {
      s.opcode = "ENDIF";
      return s;
    }

    if (s.opcode === ".CPU") {
      // CPU modules with chip variants (6502 family) pick the variant from `.cpu <name>`;
      // other names are ignored here (the host chooses the CPU module itself).
      const variant = opts.assembler && opts.assembler.resolveVariant
        ? opts.assembler.resolveVariant(s.params && s.params[0])
        : null;
      if (variant) opts.cpuVariant = variant;
      return s;
    }

    if (s.opcode === ".PRAGMA") {
      opts.PRAGMAS = opts.PRAGMAS || [];
      opts.PRAGMAS.push(s.params[0].toUpperCase());
      return s;
    }

    if (s.opcode === "EQU" ||
      s.opcode === "=" ||
      s.opcode === ".SET" ||
      s.opcode === "IF" ||
      s.opcode === "IFN" ||
      s.opcode === "IFDEF" ||
      s.opcode === "IFNDEF" ||
      s.opcode === "ELSE" ||
      s.opcode === "ENDIF" ||
      s.opcode === ".ERROR" ||
      s.opcode === ".ASSERT" ||
      s.opcode === ".PRINT" ||
      s.opcode === ".INCLUDE" ||
      s.opcode === ".INCBIN" ||
      s.opcode === ".MACRO" ||
      s.opcode === ".ENDM" ||
      s.opcode === ".BLOCK" ||
      s.opcode === ".ENDBLOCK" ||
      s.opcode === ".REPT" ||
      s.opcode === ".CPU" ||
      s.opcode === ".ENT" ||
      s.opcode === ".BINFROM" ||
      s.opcode === ".BINTO" ||
      s.opcode === ".ENGINE" ||
      s.opcode === ".PRAGMA" ||
      s.opcode === "END" ||
      s.opcode === ".END" ||
      //6809 assembler ops
      s.opcode === "BSZ" ||
      s.opcode === "FCB" ||
      s.opcode === "FCC" ||
      s.opcode === "FDB" ||
      s.opcode === "FILL" ||
      s.opcode === "RMB" ||
      s.opcode === "ZMB" ||
      s.opcode === "SETDP" ||
      //65816
      s.opcode === ".M8" ||
      s.opcode === ".X8" ||
      s.opcode === ".M16" ||
      s.opcode === ".X16" ||
      //phase, dephase
      s.opcode === ".PHASE" ||
      s.opcode === ".DEPHASE" ||
      s.opcode === ".SETPHASE" ||
      s.opcode === "ALIGN" ||
      s.opcode === ".CSTR" ||
      s.opcode === ".ISTR" ||
      s.opcode === ".PSTR" ||
      s.opcode === ".FILE" ||
      s.opcode === ".LOC" ||
      //segments
      s.opcode === ".CSEG" ||
      s.opcode === ".DSEG" ||
      s.opcode === ".ESEG" ||
      s.opcode === ".BSSEG" ||
      s.opcode === ".ZPSEG" ||
      s.opcode === ".HEAPSEG" ||
      s.opcode === ".SEGMENT" ||
      //modules
      s.opcode === ".EXPORT" ||
      s.opcode === ".EXTERN" ||
      s.opcode === ".FRAME" ||
      s.opcode === ".FRAME_INDIRECT" ||
      s.opcode === "DB" ||
      s.opcode === "DW" ||
      s.opcode === "DD" ||
      s.opcode === "DF" ||
      s.opcode === "DFF" ||
      s.opcode === "DFZXS" ||
      s.opcode === "DS") {
      return s;
    }

    if (s.opcode === ".DEBUGINFO" ||
      s.opcode === ".MACPACK" ||
      s.opcode === ".FEATURE" ||
      s.opcode === ".ZEROPAGE" ||
      s.opcode === ".SETCPU") {
      s.opcode = "";
      return s;
    }

    if (!s.opcode && s.label) {
      return s;
    }
    let ax = null
    const sOrigin = { opcode: s.opcode, params: s.params ? [...s.params] : [], paramstring: s.paramstring, notparsed: s.notparsed };
    try {
      ax = opts.assembler.parseOpcode(s, {}, Parser, opts);
    } catch (e) {
      // A mnemonic that exists only on another chip variant does not hide a user macro of the same name
      if (!(e && e.unavailable && macros[s.opcode])) {
        throw {
          // CPU operand parsers throw plain strings; whatever they reject is an operand/syntax error
          ...errKind(e, "syntax"),
          msg: e && e.msg !== undefined ? e.msg : e,
          s: s
        };
      }
    }
    //console.log("SS",JSON.stringify(s),ax)
    if (ax !== null) {
      ax.origin = sOrigin;
      return ax;
    }

    if (macros[s.opcode]) {
      s.macro = s.opcode;
      return s;
    }

    // Merlin data directives (6502 family); user macros take precedence.
    if (opts.assembler && opts.assembler.cpu === "c6502" &&
        (s.opcode === "HEX" || s.opcode === "DFB" || s.opcode === "DA")) {
      const groups = (s.params || []).map((p) => p.trim());
      const validHex = s.opcode === "HEX" && groups.length > 0 &&
        groups.every((p) => /^(?:[0-9a-fA-F]{2})+$/.test(p));

      // Preserve previously valid uncoloned labels, e.g. "DA EQU 1".
      if (!validHex && !s.label && !opts.stopFlag && s.params && s.params.length > 0) {
        const legacy = JSON.parse(JSON.stringify(s));
        legacy.addr = null;
        legacy.bytes = 0;
        legacy.oldline = s.line;
        delete legacy.opcode;
        legacy.params[0] = legacy.params[0].indexOf(":=") === 0
          ? ".SET" + legacy.params[0].substr(2)
          : legacy.params[0];
        legacy.line = s.opcode + ": " + legacy.params.join();
        if (s.remark) legacy.line += " ;" + s.remark;
        try {
          const parsed = parseLineCore(legacy, macros, {...opts, stopFlag: true, olds: s, relaxed: false});
          if (parsed && parsed.opcode) return parsed;
        } catch (e) {
          // Not a legacy label; parse as a Merlin directive below.
        }
      }

      if (s.opcode === "HEX") {
        if (!validHex) {
          throw {
            kind: "syntax",
            msg: "HEX requires an even number of hexadecimal digits (optional comma separators, no $ prefix)",
            s: s
          };
        }
        const digits = groups.join("");
        s.params = digits.match(/../g).map((h) => "$" + h);
        s.paramstring = s.params.join(",");
        s.opcode = "DB";
      } else if (s.opcode === "DFB") {
        s.opcode = "DB";
      } else {
        s.opcode = "DW";
      }
      return s;
    }

    //label bez dvojtecky
    //console.log(s,s2)
    if (!s.label && !opts.stopFlag) {
      //console.log(s)
      //let s2 = {line:s.line,numline:s.numline, addr:null,bytes:0};
      let s2 = JSON.parse(JSON.stringify(s));
      s2.addr = null;
      s2.bytes = 0;
      s2.oldline = s.line;

      if (s.remark && !s.opcode) {
        return s;
      }
      if (!s.params || s.params.length === 0)
        throw {
          kind: "syntax", msg: "Unrecognized instruction " + s.opcode,
          s: s
        };
      if (!s.opcode)
        throw {
          kind: "syntax", msg: "Unrecognized instruction " + s.opcode,
          s: s
        };
      //hotfix
      //console.log(s)
      if (s.params[0].indexOf(":=") === 0)
        s.params[0] = ".SET" + s.params[0].substr(2);
      s2.line = s.opcode + ": " + s.params.join();
      if (s.remark) s2.line += " ;" + s.remark;
      //console.log("ATTEMPT2",s2.line)
      let sx = parseLine(s2, macros, {stopFlag:true, olds:s, ...opts});
      if (!sx.opcode)
        throw {
          kind: "syntax", msg: "Unrecognized instruction " + s.opcode,
          s: s
        };
      return sx;
    }
    if (opts.stopFlag)
      throw {
        kind: "syntax", msg: "Unrecognized instruction " + opts.olds.opcode,
        s: s
      };
    throw {
      kind: "syntax", msg: "Unrecognized instruction " + s.opcode,
      s: s
    };
  };

export const parseLine = (s, macros, opts = {stopFlag:null, olds:null, assembler:null}) => {
    if (opts.relaxed && opts.errors) {
        try {
            return parseLineCore(s, macros, opts);
        } catch (e) {
            opts.errors.push({
                ...errKind(e),
                msg: e.msg || String(e),
                s: e.s || "Parse error",
                wline: s
            });
            return { _parseError: true };
        }
    }
    return parseLineCore(s, macros, opts);
};
