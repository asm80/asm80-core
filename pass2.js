import { prepareVerify } from "./utils/verify.js";
import { Parser } from "./expression-parser.js";
import { errKind } from "./errkind.js";
import { fptozx } from "./utils/fp.js";

// Token type constants mirrored from expression-parser.js
const TNUMBER = 0, TOP1 = 1, TOP2 = 2, TVAR = 3;

/**
 * Determine the relocatable segment produced by an .equ expression.
 * Returns segment string (e.g. "BSSEG") or null for absolute results.
 * Throws {msg} when the expression violates address arithmetic rules
 * (sum of two relocatable symbols, or difference of different-segment symbols).
 */
const resolveEquSegment = (exprStr, vars) => {
    const parsed = Parser.parse(exprStr);
    const stack = [];
    for (const item of parsed.tokens) {
        if (item.type_ === TNUMBER) {
            stack.push(null);
        } else if (item.type_ === TVAR) {
            const name = item.index_.toUpperCase();
            // Strip < / > byte-extraction prefix — result is always absolute
            if (name[0] === "<" || name[0] === ">") {
                stack.push(null);
            } else {
                stack.push(vars[name + "$$seg"] || null);
            }
        } else if (item.type_ === TOP2) {
            const right = stack.pop();
            const left = stack.pop();
            const op = item.index_;
            if (op === "+") {
                if (left !== null && right !== null) {
                    throw { kind: "syntax", msg: "Cannot add two relocatable symbols: segment arithmetic error" };
                }
                stack.push(left !== null ? left : right);
            } else if (op === "-") {
                if (left !== null && right !== null) {
                    if (left !== right) {
                        throw { kind: "syntax", msg: "Cannot subtract symbols from different segments: segment arithmetic error" };
                    }
                    stack.push(null); // same-segment difference → absolute
                } else if (right !== null) {
                    throw { kind: "syntax", msg: "Cannot negate a relocatable symbol: segment arithmetic error" };
                } else {
                    stack.push(left);
                }
            } else {
                // *, /, &, | etc. — result is absolute regardless
                if (left !== null || right !== null) {
                    throw { kind: "syntax", msg: "Illegal operation on relocatable symbol: segment arithmetic error" };
                }
                stack.push(null);
            }
        } else if (item.type_ === TOP1) {
            // unary operators — preserve segment for unary +, error for unary - on relocatable
            const val = stack.pop();
            if (val !== null && item.index_ === "-") {
                throw { kind: "syntax", msg: "Cannot negate a relocatable symbol: segment arithmetic error" };
            }
            stack.push(val);
        } else {
            // TFUNCALL or unknown — treat as absolute
            stack.pop();
            stack.push(null);
        }
    }
    return stack.length === 1 ? stack[0] : null;
};

/**
 * Builds a structured-clone safe location record for a diagnostic message.
 * Unlike the whole instruction object it never carries functions, so the
 * message can be sent from a Web Worker with postMessage().
 * @param {Object} op - Source line object
 * @returns {{numline: number, includedFile?: string, includedFileAtLine?: number}} Location
 */
const messageLocation = (op) => {
  const wline = { numline: op.numline };
  if (op.includedFile) {
    wline.includedFile = op.includedFile;
    wline.includedFileAtLine = op.includedFileAtLine;
  }
  return wline;
};

/**
 * Appends a non-fatal diagnostic message to the compilation result.
 * @param {Object} opts - Assembler options (receives the `messages` array)
 * @param {"info"|"warning"} type - Message severity
 * @param {string} msg - Message text
 * @param {Object} op - Source line the message belongs to
 */
const pushMessage = (opts, type, msg, op) => {
  if (!opts.messages) opts.messages = [];
  opts.messages.push({ type, msg, wline: messageLocation(op) });
};

/**
 * Formats a value for `.print`: strings verbatim, integers as `dec ($HEX)`.
 * @param {number|string} value - Evaluated expression
 * @returns {string} Display text
 */
const formatPrintValue = (value) => {
  if (typeof value === "number" && Number.isInteger(value) && value >= 0) {
    return value + " ($" + value.toString(16).toUpperCase() + ")";
  }
  return String(value);
};

/**
 * Executes `.print "text", expr, ...` (alias `.out`). Never fails the build
 * unless an expression cannot be evaluated.
 * @param {Object} op - Source line object
 * @param {Object} vars - Symbol table
 * @param {Object} opts - Assembler options
 */
const runPrint = (op, vars, opts) => {
  const params = (op.params || []).filter((p) => p !== "");
  const parts = params.map((p) => formatPrintValue(Parser.evaluate(p, vars)));
  pushMessage(opts, "info", parts.join(" "), op);
};

/**
 * Executes `.assert expr [, warning|error] [, "message"]`.
 * `error` (default) throws and fails the build, `warning` records a message.
 * @param {Object} op - Source line object
 * @param {Object} vars - Symbol table
 * @param {Object} opts - Assembler options
 * @throws {Object} Error object when the assertion fails with severity `error`
 */
const runAssert = (op, vars, opts) => {
  if (opts.PRAGMAS && opts.PRAGMAS.indexOf("MODULE") > -1) {
    throw { kind: "directive", msg: ".ASSERT is not supported in modules (addresses are relocatable)", s: op };
  }
  const params = op.params || [];
  if (!params.length || params[0] === "") {
    throw { kind: "directive", msg: ".ASSERT needs an expression", s: op };
  }
  let severity = "error";
  let text = null;
  for (const raw of params.slice(1)) {
    if (raw[0] === "\"" || raw[0] === "'") {
      text = raw.slice(1, -1);
    } else if (/^(warning|error)$/i.test(raw)) {
      severity = raw.toLowerCase();
    } else {
      throw { kind: "directive", msg: "Invalid .ASSERT severity '" + raw + "' (use warning or error)", s: op };
    }
  }
  if (Parser.evaluate(params[0], vars)) return;
  const msg = "Assertion failed: " + (text !== null ? text : params[0]);
  if (severity === "warning") {
    pushMessage(opts, "warning", msg, op);
    return;
  }
  throw { kind: "directive", msg, s: op };
};

/**
 * Druhý průchod assembleru: generuje výstupní bajty, vyhodnocuje hodnoty a sekce, řeší direktivy a instrukce
 * @param {[Array, Object]} vx - Výsledek z pass1: [pole řádků, symbolická tabulka]
 * @param {Object} opts - Možnosti assembleru (včetně endian, PRAGMAS, xref, atd.)
 * @returns {[Array, Object]} Upravené pole řádků s bajty a symbolická tabulka
 * @throws {Object} Pokud dojde k chybě v syntaxi nebo logice
 */
export const pass2 = (vx, opts) => {

    const charVar8 = (dta) => {
        if (opts.PRAGMAS.RELAX) {
          if (typeof dta == "string") {
            return dta.charCodeAt(0) & 0xff;
          } else {
            return dta & 0xff;
          }
        } else {
          //strict
          if (typeof dta == "string") {
            if (dta.length != 1) throw {kind: "range", msg:"String parameter too long (" + dta + ")"};
            return dta.charCodeAt(0) & 0xff;
          } else {
            if (dta > 255) throw {kind: "range", msg:"Param out of bound (" + dta + ")"};
            if (dta < -128) throw {kind: "range", msg:"Param out of bound (" + dta + ")"};
            return dta & 0xff;
          }
        }
      };
      /*
      //never used
      const charVar16 = (dta) => {
        if (typeof dta == "string") {
          return dta.charCodeAt(0) & 0xff;
        } else {
          return dta & 0xff;
        }
      };
      */
    
      /*
      //not yet implemented
      const nextAnon = (V, i) => {
        console.log("AnonNext", i);
      }
      */
    


    let V = vx[0];
    let vars = vx[1];
    //		console.log(vars);
    let op = null, dta = null, m, bts, l;
    let blocks = [];
    let ifskip = 0;
    let cond;
    let doif = 0;

    for (let i = 0, j = V.length; i < j; i++) {
      try {
        op = V[i];
        op.pass = 2;

        if (op.opcode === "ENDIF") {
          ifskip = 0;
          continue;
        }

        if (op.opcode === "ELSE") {
          ifskip = ifskip ? 0 : 1;
          continue;
        }

        if (ifskip) {
          continue;
        }

        if (op.opcode === ".ERROR") {
          //console.log("ERROR", op)
          throw {
            kind: "directive",
            msg: op.paramstring,
            s: op
          };
          //continue;
        }

        if (op.opcode === ".VERIFY") {
          if (!opts.verifyChecks) opts.verifyChecks = [];
          opts.verifyChecks.push(prepareVerify(op, vars));
          continue;
        }

        if (op.opcode === ".ASSERT" || op.opcode === ".PRINT") {
          vars._PC = op.addr;
          if (op.opcode === ".ASSERT") runAssert(op, vars, opts);
          else runPrint(op, vars, opts);
          continue;
        }

        if (op.opcode === "IF") {
          //Parser.evaluate(op.params[0], vars);
          try {
            cond = Parser.evaluate(op.params[0], vars);
            //console.log("IF", op.params, cond)
            if (!cond) ifskip = 1;
          } catch (e) {
            //console.log("CATCH",e)
            throw {
              kind: "directive", msg: "IF condition mismatched"
            };
            /* c8 ignore next 2 */
            ifskip = 1;
          }
          /* c8 ignore next */
          continue;
        }
        if (op.opcode === "IFN") {
          try {
            cond = Parser.evaluate(op.params[0], vars);
            if (cond) ifskip = 1;
          } catch (e) {
            throw {
              kind: "directive", msg: "IF condition mismatched"
            };
          }
          continue;
        }

        vars._PC = op.addr;
        //console.log(vars._PC,op);
        if (op.cpuWarning) pushMessage(opts, "warning", op.cpuWarning, op);

        //try to count symbols usage
        // usage in param 1

        //for (let parIdx=0;parIdx<(op.params?op.params.length:0);parIdx++) {
        for (const param of op.params || []) {
          //const param = op.params[parIdx];

          try {
            let usage = Parser.usage(param.replace(/^[#<>]/, '').replace(/^\[(.+)\]$/, '$1').toUpperCase(), vars);
            if(usage.length>0) op.usage=usage;
            //for (let u = 0; u < usage.length; u++) {
            for (let varname of usage) {
              //let varname = usage[u];
              if (!opts.xref[varname].usage) opts.xref[varname].usage = [];
              opts.xref[varname].usage.push({
                line: op.numline,
                file: op.includedFile || "*main*",
              });
            }
          } catch (e) { ; }
        }
        /*
        // usage in param 2
        try {
          let usage = Parser.usage(op.params[1].toUpperCase(), vars);
          for (let u = 0; u < usage.length; u++) {
            if (!opts.xref[usage[u]].usage) opts.xref[usage[u]].usage = [];
            opts.xref[usage[u]].usage.push({
              line: op.numline,
              file: op.includedFile || "*main*",
            });
          }
        } catch (e) { }
        */
        // usage ------------------

        if (op.opcode === ".BLOCK") {
          //blocks.push(op.numline);
          if (!op.includedFileAtLine) blocks.push(op.numline);
          else blocks.push(op.numline + "@" + op.includedFileAtLine);
          let redef = vars["__" + blocks.join("/")];
          //for (let nn = 0; nn < redef.length; nn++) {
          for (let varname of redef) {
            //vars[blocks.join("/") + "/" + redef[nn]] = vars[redef[nn]];
            vars[blocks.join("/") + "/" + varname] = vars[varname];
            //vars[redef[nn]] = vars[blocks.join("/") + "/" + redef[nn] + "$"];
            vars[varname] = vars[blocks.join("/") + "/" + varname + "$"];
          }
          continue;
        }
        if (op.opcode === ".ENDBLOCK") {
          let redef = vars["__" + blocks.join("/")];
          //for (let nn = 0; nn < redef.length; nn++) {
          for (let varname of redef) {
            //vars[redef[nn]] = vars[blocks.join("/") + "/" + redef[nn]];
            vars[varname] = vars[blocks.join("/") + "/" + varname];
            if (vars[varname] === undefined) delete vars[varname];
            //vars[blocks.join("/") + "/" + redef[nn]] = null;
            vars[blocks.join("/") + "/" + varname] = null;
          }
          blocks.pop();
          //console.log(vars);
          continue;
        }

        if (op.opcode === ".ENT") {
          opts.ENT = Parser.evaluate(op.params[0], vars);
          continue;
        }

        if (op.opcode === ".BINFROM") {
          opts.BINFROM = Parser.evaluate(op.params[0], vars);
          continue;
        }

        if (op.opcode === ".BINTO") {
          opts.BINTO = Parser.evaluate(op.params[0], vars);
          continue;
        }

        /*
        //not yet implemented
        if (op.opcode === ".SETPHASE") {
          if (!opts.PHASES) opts.PHASES = {};
          opts.PHASES[op.addr] = op.params[0];
          continue;
        }
        */

        if (op.opcode === ".ENGINE") {
          opts.ENGINE = op.params[0];
          continue;
        }
        /*
      if (op.opcode === ".PRAGMA") {
        opts.PRAGMAS=opts.PRAGMAS || [];
        opts.PRAGMAS.push(op.params[0].toUpperCase());
        continue;
      }
      */
        if (op.opcode === "EQU") {
          //console.log(op.label);
          if (!op.label) throw {
            kind: "directive", msg: "EQU without label",
            s: op
          };
          vars[op.label] = Parser.evaluate(op.params[0], vars);
          const equSeg = resolveEquSegment(op.params[0], vars);
          if (equSeg !== null) vars[op.label + "$$seg"] = equSeg;
          continue;
        }
        if (op.opcode === ".SET" || op.opcode === ":=") {
          //console.log(op.label, op.params[0], vars);
          vars[op.label] = Parser.evaluate(op.params[0], vars);
          continue;
        }
        if (op.opcode === "DB" || op.opcode === "FCB") {
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              op.lens[bts++] = Math.floor(m % 256);
              continue;
            }
            if (typeof m === "string") {
              for (let mm = 0; mm < m.length; mm++) {
                op.lens[bts++] = m.charCodeAt(mm);
              }
              continue;
            }
          }
          continue;
        }
        if (op.opcode === "FCC") {
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            let mystring = param.trim();
            let delim = mystring[0];
            let m = mystring.substr(1, mystring.length - 2);
            for (let mm = 0; mm < m.length; mm++) {
              op.lens[bts++] = m.charCodeAt(mm);
            }
          }
          continue;
        }

        if (op.opcode === ".CSTR") {
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              op.lens[bts++] = Math.floor(m % 256);
              continue;
            }
            if (typeof m === "string") {
              for (let mm = 0; mm < m.length; mm++) {
                op.lens[bts++] = m.charCodeAt(mm);
              }
              continue;
            }
          }
          op.lens[bts++] = 0;
          continue;
        }

        if (op.opcode === ".PSTR") {
          bts = 1;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              op.lens[bts++] = Math.floor(m % 256);
              continue;
            }
            if (typeof m === "string") {
              for (let mm = 0; mm < m.length; mm++) {
                op.lens[bts++] = m.charCodeAt(mm);
              }
              continue;
            }
          }
          op.lens[0] = bts - 1;
          continue;
        }

        if (op.opcode === ".ISTR") {
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              op.lens[bts++] = Math.floor(m % 128);
              continue;
            }
            if (typeof m === "string") {
              for (let mm = 0; mm < m.length; mm++) {
                op.lens[bts++] = m.charCodeAt(mm) & 0x7f;
              }
              continue;
            }
          }
          op.lens[bts - 1] = op.lens[bts - 1] | 0x80;
          continue;
        }

        if (op.opcode === "DW" || op.opcode === "FDB") {
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              if (opts.endian) {
                op.lens[bts++] = Math.floor(m / 256);
                op.lens[bts++] = Math.floor(m % 256);
              } else {
                op.lens[bts++] = Math.floor(m % 256);
                op.lens[bts++] = Math.floor(m / 256);
              }
              continue;
            }
          }
          continue;
        }

        if (op.opcode === "DD") {
          //console.error("DD")
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              //console.error(m)
              let b = new ArrayBuffer(4);
              let c = new Int32Array(b);
              c[0] = m;
              let a = new Uint8Array(b);
              if (opts.endian) {
                op.lens[bts++] = a[3];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[0];
              } else {
                op.lens[bts++] = a[0];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[3];
              }
              continue;
            }
          }
          continue;
        }

        if (op.opcode === "DF") {
          //console.error("DD")
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              //console.error(m)
              let b = new ArrayBuffer(4);
              let c = new Float32Array(b);
              c[0] = m;
              let a = new Uint8Array(b);
              if (opts.endian) {
                op.lens[bts++] = a[3];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[0];
              } else {
                op.lens[bts++] = a[0];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[3];
              }
              continue;
            }
          }
          continue;
        }
        if (op.opcode === "DFF") {
          //console.error("DD")
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              //console.error(m)
              let b = new ArrayBuffer(8);
              let c = new Float64Array(b);
              c[0] = m;
              let a = new Uint8Array(b);
              if (opts.endian) {
                op.lens[bts++] = a[7];
                op.lens[bts++] = a[6];
                op.lens[bts++] = a[5];
                op.lens[bts++] = a[4];
                op.lens[bts++] = a[3];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[0];
              } else {
                op.lens[bts++] = a[0];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[3];
                op.lens[bts++] = a[4];
                op.lens[bts++] = a[5];
                op.lens[bts++] = a[6];
                op.lens[bts++] = a[7];
              }
              continue;
            }
          }
          continue;
        }

        if (op.opcode === "DFZXS") {
          //console.error("DD")
          bts = 0;
          op.lens = [];
          //for (l = 0; l < op.params.length; l++) {
          for (let param of op.params) {
            m = Parser.evaluate(param, vars);
            if (typeof m === "number") {
              //console.error(m)
              let a = fptozx(m, false); //uncomment if you want to use the old fptozx with no ZX int number support
              //let a = fptozx(m);
              //console.log(m,a)
              if (opts.endian) {
                op.lens[bts++] = a[4];
                op.lens[bts++] = a[3];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[0];
              } else {
                op.lens[bts++] = a[0];
                op.lens[bts++] = a[1];
                op.lens[bts++] = a[2];
                op.lens[bts++] = a[3];
                op.lens[bts++] = a[4];
              }
              continue;
            }
          }
          continue;
        }

        /*
      if (op.opcode === "DS") {
        console.log(op);
      }
*/
        //Tady se děje magie s instrukcí
        if (op.anonymousLabel) {
          //console.log(op);
          vars["ANON_PREV_2"] = ["ANON_PREV_1"];
          vars["ANON_PREV_1"] = op.addr;
          //console.log(vars);
        }

        if (op.lens && typeof op.lens[0] === "function") {
          op.lens[0] = charVar8(op.lens[0](vars));
        }

        if (op.lens && op.lens[1] && typeof op.lens[1] === "function") {
          if (op.lens[2] === "addr24") {
            //3 bytes - 65816 modes
            dta = op.lens[1](vars);
            if (opts.endian) {
              op.lens[3] = Math.floor(dta % 256);
              op.lens[2] = Math.floor((dta >> 8) % 256);
              op.lens[1] = Math.floor((dta >> 16) & 0xff);
            } else {
              op.lens[1] = Math.floor(dta % 256);
              op.lens[2] = Math.floor((dta >> 8) % 256);
              op.lens[3] = Math.floor((dta >> 16) & 0xff);
            }
          } else if (op.lens[2] === "addr32") {
            //3 bytes - 65816 modes
            dta = op.lens[1](vars);
            if (opts.endian) {
              op.lens[4] = Math.floor(dta % 256);
              op.lens[3] = Math.floor((dta >> 8) % 256);
              op.lens[2] = Math.floor((dta >> 16) & 0xff);
              op.lens[1] = Math.floor((dta >> 24) & 0xff);
            } else {
              op.lens[1] = Math.floor(dta % 256);
              op.lens[2] = Math.floor((dta >> 8) % 256);
              op.lens[3] = Math.floor((dta >> 16) & 0xff);
              op.lens[4] = Math.floor((dta >> 24) & 0xff);
            }
          } else if (op.lens[2] === null) {
            //2 bytes
            dta = op.lens[1](vars);
            if (typeof dta == "string") {
              if (opts.endian) {
                op.lens[1] = dta.charCodeAt(0) & 0xff;
                op.lens[2] = dta.charCodeAt(1) & 0xff;
              } else {
                op.lens[2] = dta.charCodeAt(0) & 0xff;
                op.lens[1] = dta.charCodeAt(1) & 0xff;
              }
            } else {
              if (opts.endian) {
                op.lens[2] = Math.floor(dta % 256);
                op.lens[1] = Math.floor(dta / 256);
              } else {
                op.lens[1] = Math.floor(dta % 256);
                op.lens[2] = Math.floor(dta / 256);
              }
            }
          } else {
            dta = op.lens[1](vars);
            op.lens[1] = charVar8(dta);
          }
        }
        if (op.lens && op.lens.length > 2 && typeof op.lens[2] == "function") {
          //				console.log("OPLENS3",op.lens[3], op.lens[2]);
          dta = op.lens[2](vars);
          if (op.lens[3] === null) {
            dta = op.lens[2](vars);
            if (typeof dta == "string") {
              if (opts.endian) {
                op.lens[2] = dta.charCodeAt(0) & 0xff;
                op.lens[3] = dta.charCodeAt(1) & 0xff;
              } else {
                op.lens[3] = dta.charCodeAt(0) & 0xff;
                op.lens[2] = dta.charCodeAt(1) & 0xff;
              }
            } else {
              if (opts.endian) {
                op.lens[3] = dta & 0xff;
                op.lens[2] = dta >> 8;
              } else {
                op.lens[2] = dta & 0xff;
                op.lens[3] = dta >> 8;
              }
            }
          } else {
            op.lens[2] = charVar8(dta);
          }
        }

        if (op.lens && op.lens.length > 3 && typeof op.lens[3] == "function") {
          dta = op.lens[3](vars);
          if (op.lens[4] === null) {
            dta = op.lens[3](vars);
            if (typeof dta == "string") {
              if (opts.endian) {
                op.lens[3] = dta.charCodeAt(0) & 0xff;
                op.lens[4] = dta.charCodeAt(1) & 0xff;
              } else {
                op.lens[4] = dta.charCodeAt(0) & 0xff;
                op.lens[3] = dta.charCodeAt(1) & 0xff;
              }
            } else {
              if (opts.endian) {
                op.lens[4] = dta & 0xff;
                op.lens[3] = dta >> 8;
              } else {
                op.lens[3] = dta & 0xff;
                op.lens[4] = dta >> 8;
              }
            }
          } else {
            op.lens[3] = charVar8(dta);
          }

          //				op.lens[3] = charVar8(op.lens[3](vars)) & 0xff;
        }

        if (op.lens && op.lens.length > 1) {
          if (typeof op.lens[1] == "string") {
            op.lens[1] = op.lens[1].charCodeAt(0);
          }
          if (isNaN(op.lens[1])) {
            //console.log(1201,op)
            throw {
              kind: "range", msg: "param out of bounds, NaN"
            };
          }
          if ((op.lens[1] > 255 || op.lens[1] < -128) && op.lens.length == 2) {
            throw {
              kind: "range", msg: "param out of bounds - " + op.lens[1]
            };
          }
          if (op.lens[1] < 0) {
            op.lens[1] = 256 + op.lens[1];
          }
        }

        //console.log(op.lens,op)
        //xref usage
      } catch (e) {
        if (opts.relaxed && opts.errors) {
          opts.errors.push({
            ...errKind(e),
            msg: e.msg || String(e),
            s: e.s || "Pass2 error",
            wline: op
          });
          continue;
        }
        throw {
          ...errKind(e),
          msg: e.msg,
          s: op,
          e: e
        };
      }
    }

    return [V, vars];
  };
