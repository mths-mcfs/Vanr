// Wiki links in markdown, in the Obsidian format: [[target]], [[target|text]], [[target#Heading]],
// [[target#^block]], ![[embed]] and block ids `^id` at the end of a line. Code (fenced blocks and inline
// code spans) and %% %% comments do not count. Pure functions: the server and the front end use the same ones.

export interface WikiLinkRef {
  /** The whole text as it is in the markdown, with `!`, brackets, heading and link text. */
  raw: string;
  /** Target without heading or link text (`Folder/Page`), trimmed. */
  target: string;
  /** `Heading` of [[a#Heading]] or `^block` of [[a#^block]]; null without an anchor. */
  anchor: string | null;
  linkText: string | null;
  embed: boolean;
  /** Position in the markdown (start inclusive, end exclusive). */
  start: number;
  end: number;
}

export interface Heading {
  level: number;
  text: string;
  line: number;
}

/** Fenced code in containers, code spans and comments, in original source offsets. */
export function codeRanges(md: string): [number, number][] {
  const ranges: [number, number][] = [];
  let open: { char: string; len: number; start: number; quote: number; indent: number } | null = null;
  let at = 0;
  for (const line of md.split("\n")) {
    let content = line.replace(/\r$/, "");
    let quote = 0;
    let marker = /^ {0,3}>[ \t]?/.exec(content);
    while (marker && (!open || quote < open.quote)) {
      quote++;
      content = content.slice(marker[0].length);
      marker = /^ {0,3}>[ \t]?/.exec(content);
    }
    if (open && (quote !== open.quote || (content.trim() && content.search(/\S/) < open.indent))) {
      ranges.push([open.start, at]);
      open = null;
    }
    let indent = 0;
    if (open) content = content.slice(open.indent);
    else {
      let list = /^(?: {0,3})(?:[-+*]|\d+[.)])[ \t]+/.exec(content);
      while (list) {
        indent += list[0].length;
        content = content.slice(list[0].length);
        list = /^(?: {0,3})(?:[-+*]|\d+[.)])[ \t]+/.exec(content);
      }
    }
    const fence = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(content);
    const mark = fence?.[1] ?? "";
    if (fence && open) {
      if (mark[0] === open.char && mark.length >= open.len && !fence[2]?.trim()) {
        ranges.push([open.start, at + line.length]);
        open = null;
      }
    } else if (fence && !(mark[0] === "`" && fence[2]?.includes("`"))) {
      open = { char: mark[0] ?? "`", len: mark.length, start: at, quote, indent };
    }
    at += line.length + 1;
  }
  if (open) ranges.push([open.start, md.length]);

  // Index each delimiter run once. Failed openers never search the same suffix again.
  const marks: { at: number; end: number; key: string; next: number; section: number }[] = [];
  let fenceIndex = 0;
  for (const m of md.matchAll(/`+|%%|\r?\n[ \t]*\r?\n/g)) {
    const at = m.index;
    while (ranges[fenceIndex] && at >= (ranges[fenceIndex]?.[1] ?? 0)) fenceIndex++;
    if (ranges[fenceIndex] && at >= (ranges[fenceIndex]?.[0] ?? 0)) continue;
    marks.push({
      at,
      end: at + m[0].length,
      key: m[0][0] === "`" ? String(m[0].length) : m[0] === "%%" ? "comment" : "break",
      next: -1,
      section: fenceIndex,
    });
  }
  const next = new Map<string, number>();
  for (let i = marks.length - 1; i >= 0; i--) {
    const mark = marks[i];
    if (!mark) continue;
    if (mark.key === "break") {
      const comment = next.get("comment");
      next.clear();
      if (comment !== undefined) next.set("comment", comment);
    } else {
      mark.next = next.get(mark.key) ?? -1;
      next.set(mark.key, i);
    }
  }
  for (let i = 0; i < marks.length; i++) {
    const mark = marks[i];
    const end = mark && marks[mark.next];
    if (!mark || !end) continue;
    // A span must stay outside fenced code, even if its delimiters have the same length.
    if (mark.key !== "comment" && mark.section !== end.section) continue;
    ranges.push([mark.at, end.end]);
    i = mark.next;
  }
  return ranges.sort((a, b) => a[0] - b[0]);
}

declare const mergedRangeBrand: unique symbol;
type MergedRanges = readonly [number, number][] & { readonly [mergedRangeBrand]: true };

function mergedCodeRanges(md: string): MergedRanges {
  const ranges = codeRanges(md);
  let write = 0;
  for (let i = 0; i < ranges.length; i++) {
    const cur = ranges[i];
    if (!cur || cur[0] >= cur[1]) continue;
    const prev = write > 0 ? ranges[write - 1] : undefined;
    if (prev && cur[0] <= prev[1]) {
      if (cur[1] > prev[1]) prev[1] = cur[1];
    } else {
      ranges[write++] = cur;
    }
  }
  ranges.length = write;
  return ranges as unknown as MergedRanges;
}

function inside(ranges: MergedRanges, at: number): boolean {
  let lo = 0;
  let hi = ranges.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1;
    const range = ranges[mid];
    if (!range) break;
    if (at < range[0]) hi = mid - 1;
    else if (at >= range[1]) lo = mid + 1;
    else return true;
  }
  return false;
}

export function parseLinkInner(inner: string): Pick<WikiLinkRef, "target" | "anchor" | "linkText"> {
  const bar = inner.indexOf("|");
  const head = bar >= 0 ? inner.slice(0, bar).replace(/\\$/, "") : inner;
  const linkText = bar >= 0 ? inner.slice(bar + 1).trim() || null : null;
  const hash = head.indexOf("#");
  const target = (hash >= 0 ? head.slice(0, hash) : head).trim();
  const anchor = hash >= 0 ? head.slice(hash + 1).trim() || null : null;
  return { target, anchor, linkText };
}

/** Every link and embed outside code, in the order they appear. */
export function parseWikiLinks(md: string): WikiLinkRef[] {
  const skip = mergedCodeRanges(md);
  const out: WikiLinkRef[] = [];
  let range = 0;
  for (let i = 0; i < md.length; ) {
    while (skip[range] && i >= (skip[range]?.[1] ?? 0)) range++;
    if (skip[range] && i >= (skip[range]?.[0] ?? 0)) {
      i = skip[range]?.[1] ?? md.length;
      continue;
    }
    const embed = md.startsWith("![[", i);
    if ((!embed && !md.startsWith("[[", i)) || md[i - 1] === "\\") {
      i++;
      continue;
    }
    const start = i;
    const body = i + (embed ? 3 : 2);
    i = body;
    while (i < md.length && md[i] !== "]" && md[i] !== "\n") i++;
    if (i === body || !md.startsWith("]]", i)) continue;
    const end = i + 2;
    const parsed = parseLinkInner(md.slice(body, i));
    i = end;
    if (!parsed.target && !parsed.anchor) continue;
    out.push({ raw: md.slice(start, end), embed, start, end, ...parsed });
  }
  return out;
}

/** Block ids: `text ^id` at the end of a line, or `^id` alone on a line (after a table). */
export function blockIds(md: string): string[] {
  const skip = mergedCodeRanges(md);
  const out: string[] = [];
  for (const m of md.matchAll(/(?:^|[ \t])\^([A-Za-z0-9-]+)[ \t]*$/gm)) {
    if (inside(skip, m.index ?? 0)) continue;
    if (m[1]) out.push(m[1]);
  }
  return [...new Set(out)];
}

/** ATX and setext headings outside code, with the (0-based) line where they start. */
export function headings(md: string): Heading[] {
  const skip = mergedCodeRanges(md);
  const lines = md.split("\n");
  const out: Heading[] = [];
  let offset = 0;
  for (let i = 0; i < lines.length; i++) {
    const source = lines[i] ?? "";
    const line = source.replace(/\r$/, "");
    const here = offset;
    offset += source.length + 1;
    if (inside(skip, here)) continue;
    const atx = /^ {0,3}(#{1,6})[ \t]+(.*?)(?:[ \t]+#+)?[ \t]*$/.exec(line);
    if (atx) {
      out.push({ level: (atx[1] ?? "#").length, text: cleanHeading(atx[2] ?? ""), line: i });
      continue;
    }
    const next = (lines[i + 1] ?? "").replace(/\r$/, "");
    if (line.trim() && !/^\s*([-*+>|]|\d+[.)])\s/.test(line) && /^ {0,3}(=+|-+)[ \t]*$/.test(next)) {
      out.push({ level: next.trim().startsWith("=") ? 1 : 2, text: cleanHeading(line.trim()), line: i });
    }
  }
  return out;
}

const ASCII_PUNCT = new Uint8Array(128);
for (const ch of "!\"#$%&'()*+,-./:;<=>?@[\\]^_`{|}~") {
  ASCII_PUNCT[ch.charCodeAt(0)] = 1;
}

const HEADING_SPECIAL = new Uint8Array(128);
for (const code of [0, 10, 13, 38, 42, 60, 61, 91, 92, 95, 96, 126]) {
  HEADING_SPECIAL[code] = 1;
}

const INLINE_SPECIAL = new Uint8Array(128);
for (const code of [10, 13, 33, 38, 42, 60, 91, 92, 93, 95, 96]) {
  INLINE_SPECIAL[code] = 1;
}

const UNICODE_PUNCT_RE = /[\p{P}\p{S}]/u;
const UNICODE_WS_RE = /\s/;

// All 2,125 HTML5 named character references (base36 codepoint(s) -> comma-separated names).
const HTML5_ENTITIES_PACKED =
  "5i:AElig 12:AMP,amp 5d:Aacute 76:Abreve 5e:Acirc sw:Acy 2kn8:Afr 5c:Agrave pd:Alpha 74:Amacr 8cz:And 78:Aogon 2koo:Aopf 6e9:ApplyFunction,af 5h:Aring,angst 2kkc:Ascr 6s4:Assign,colone,coloneq 5f:Atilde 5g:Auml 6qe:Backslash,setminus,setmn,smallsetminus,ssetmn 8h3:Barv 6x2:Barwed,doublebarwedge sx:Bcy 6r9:Because,becaus,because 6jw:Bernoullis,Bscr,bernou pe:Beta 2kn9:Bfr 2kop:Bopf k8:Breve,breve 6ry:Bumpeq,HumpDownHump,bump tj:CHcy 4p:COPY,copy 7a:Cacute 6vm:Cap 6kl:CapitalDifferentialD,DD 6jx:Cayleys,Cfr 7g:Ccaron 5j:Ccedil 7c:Ccirc 6r4:Cconint 7e:Cdot 54:Cedilla,cedil 53:CenterDot,centerdot,middot pz:Chi 6u1:CircleDot,odot 6ty:CircleMinus,ominus 6tx:CirclePlus,oplus 6tz:CircleTimes,otimes 6r6:ClockwiseContourIntegral,cwconint 6cd:CloseCurlyDoubleQuote,rdquo,rdquor 6c9:CloseCurlyQuote,rsquo,rsquor 6rb:Colon,Proportion 8dw:Colone 6sh:Congruent,equiv 6r3:Conint,DoubleContourIntegral 6r2:ContourIntegral,conint,oint 6iq:Copf,complexes 6q8:Coproduct,coprod 6r7:CounterClockwiseContourIntegral,awconint 8bz:Cross 2kke:Cscr 6vn:Cup 6rx:CupCap,asympeq 841:DDotrahd si:DJcy sl:DScy sv:DZcy 6ch:Dagger,ddagger 6n5:Darr 8h0:Dashv,DoubleLeftTee 7i:Dcaron t0:Dcy 6pz:Del,nabla pg:Delta 2knb:Dfr 50:DiacriticalAcute,acute k9:DiacriticalDot,dot kd:DiacriticalDoubleAcute,dblac 2o:DiacriticalGrave,grave kc:DiacriticalTilde,tilde 6v8:Diamond,diam,diamond 6km:DifferentialD,dd 2kor:Dopf 4o:Dot,DoubleDot,die,uml 6ho:DotDot 6s0:DotEqual,doteq,esdot 6oj:DoubleDownArrow,Downarrow,dArr 6og:DoubleLeftArrow,Leftarrow,lArr 6ok:DoubleLeftRightArrow,Leftrightarrow,hArr,iff 7w8:DoubleLongLeftArrow,Longleftarrow,xlArr 7wa:DoubleLongLeftRightArrow,Longleftrightarrow,xhArr 7w9:DoubleLongRightArrow,Longrightarrow,xrArr 6oi:DoubleRightArrow,Implies,Rightarrow,rArr 6ug:DoubleRightTee,vDash 6oh:DoubleUpArrow,Uparrow,uArr 6ol:DoubleUpDownArrow,Updownarrow,vArr 6qt:DoubleVerticalBar,par,parallel,shortparallel,spar 6mr:DownArrow,ShortDownArrow,darr,downarrow 843:DownArrowBar 6ph:DownArrowUpArrow,duarr lt:DownBreve 85s:DownLeftRightVector 866:DownLeftTeeVector 6nx:DownLeftVector,leftharpoondown,lhard 85y:DownLeftVectorBar 867:DownRightTeeVector 6o1:DownRightVector,rhard,rightharpoondown 85z:DownRightVectorBar 6uc:DownTee,top 6nb:DownTeeArrow,mapstodown 2kkf:Dscr 7k:Dstrok 96:ENG 5s:ETH 5l:Eacute 7u:Ecaron 5m:Ecirc tp:Ecy 7q:Edot 2knc:Efr 5k:Egrave 6q0:Element,in,isin,isinv 7m:Emacr 7i3:EmptySmallSquare 7fv:EmptyVerySmallSquare 7s:Eogon 2kos:Eopf ph:Epsilon 8dx:Equal 6rm:EqualTilde,eqsim,esim 6oc:Equilibrium,rightleftharpoons,rlhar 6k0:Escr,expectation 8dv:Esim pj:Eta 5n:Euml 6pv:Exists,exist 6kn:ExponentialE,ee,exponentiale tg:Fcy 2knd:Ffr 7i4:FilledSmallSquare 7fu:FilledVerySmallSquare,blacksquare,squarf,squf 2kot:Fopf 6ps:ForAll,forall 6k1:Fouriertrf,Fscr sj:GJcy 1q:GT,gt pf:Gamma rg:Gammad 7y:Gbreve 82:Gcedil 7w:Gcirc sz:Gcy 80:Gdot 2kne:Gfr 6vt:Gg,ggg 2kou:Gopf 6sl:GreaterEqual,ge,geq 6vv:GreaterEqualLess,gel,gtreqless 6sn:GreaterFullEqual,gE,geqq 8f6:GreaterGreater 6t3:GreaterLess,gl,gtrless 8e6:GreaterSlantEqual,geqslant,ges 6sz:GreaterTilde,gsim,gtrsim 2kki:Gscr 6sr:Gt,NestedGreaterGreater,gg tm:HARDcy jr:Hacek,caron 2m:Hat 84:Hcirc 6j0:Hfr,Poincareplane 6iz:HilbertSpace,Hscr,hamilt 6j1:Hopf,quaternions 7b4:HorizontalLine,boxh 86:Hstrok 6rz:HumpEqual,bumpe,bumpeq t1:IEcy 8i:IJlig sh:IOcy 5p:Iacute 5q:Icirc t4:Icy 8g:Idot 6j5:Ifr,Im,image,imagpart 5o:Igrave 8a:Imacr 6ko:ImaginaryI,ii 6r0:Int 6qz:Integral,int 6v6:Intersection,bigcap,xcap 6eb:InvisibleComma,ic 6ea:InvisibleTimes,it 8e:Iogon 2kow:Iopf pl:Iota 6j4:Iscr,imagline 88:Itilde sm:Iukcy 5r:Iuml 8k:Jcirc t5:Jcy 2knh:Jfr 2kox:Jopf 2kkl:Jscr so:Jsercy sk:Jukcy th:KHcy ss:KJcy pm:Kappa 8m:Kcedil t6:Kcy 2kni:Kfr 2koy:Kopf 2kkm:Kscr sp:LJcy 1o:LT,lt 8p:Lacute pn:Lambda 7vu:Lang 6j6:Laplacetrf,Lscr,lagran 6n2:Larr,twoheadleftarrow 8t:Lcaron 8r:Lcedil t7:Lcy 7vs:LeftAngleBracket,lang,langle 6mo:LeftArrow,ShortLeftArrow,larr,leftarrow,slarr 6p0:LeftArrowBar,larrb 6o6:LeftArrowRightArrow,leftrightarrows,lrarr 6x4:LeftCeiling,lceil 7vq:LeftDoubleBracket,lobrk 869:LeftDownTeeVector 6o3:LeftDownVector,dharl,downharpoonleft 861:LeftDownVectorBar 6x6:LeftFloor,lfloor 6ms:LeftRightArrow,harr,leftrightarrow 85q:LeftRightVector 6ub:LeftTee,dashv 6n8:LeftTeeArrow,mapstoleft 862:LeftTeeVector 6uq:LeftTriangle,vartriangleleft,vltri 89b:LeftTriangleBar 6us:LeftTriangleEqual,ltrie,trianglelefteq 85t:LeftUpDownVector 868:LeftUpTeeVector 6nz:LeftUpVector,uharl,upharpoonleft 860:LeftUpVectorBar 6nw:LeftVector,leftharpoonup,lharu 85u:LeftVectorBar 6vu:LessEqualGreater,leg,lesseqgtr 6sm:LessFullEqual,lE,leqq 6t2:LessGreater,lessgtr,lg 8f5:LessLess 8e5:LessSlantEqual,leqslant,les 6sy:LessTilde,lesssim,lsim 2knj:Lfr 6vs:Ll 6oq:Lleftarrow,lAarr 8v:Lmidot 7w5:LongLeftArrow,longleftarrow,xlarr 7w7:LongLeftRightArrow,longleftrightarrow,xharr 7w6:LongRightArrow,longrightarrow,xrarr 2koz:Lopf 6mx:LowerLeftArrow,swarr,swarrow 6mw:LowerRightArrow,searr,searrow 6nk:Lsh,lsh 8x:Lstrok 6sq:Lt,NestedLessLess,ll 83p:Map t8:Mcy 6e7:MediumSpace 6k3:Mellintrf,Mscr,phmmat 2knk:Mfr 6qb:MinusPlus,mnplus,mp 2kp0:Mopf po:Mu sq:NJcy 8z:Nacute 93:Ncaron 91:Ncedil t9:Ncy 6bv:NegativeMediumSpace,NegativeThickSpace,NegativeThinSpace,NegativeVeryThinSpace,ZeroWidthSpace a:NewLine 2knl:Nfr 6e8:NoBreak 4g:NonBreakingSpace,nbsp 6j9:Nopf,naturals 8h8:Not 6si:NotCongruent,nequiv 6st:NotCupCap 6qu:NotDoubleVerticalBar,npar,nparallel,nshortparallel,nspar 6q1:NotElement,notin,notinva 6sg:NotEqual,ne 6rm+mw:NotEqualTilde,nesim 6pw:NotExists,nexist,nexists 6sv:NotGreater,ngt,ngtr 6sx:NotGreaterEqual,nge,ngeq 6sn+mw:NotGreaterFullEqual,ngE,ngeqq 6sr+mw:NotGreaterGreater,nGtv 6t5:NotGreaterLess,ntgl 8e6+mw:NotGreaterSlantEqual,ngeqslant,nges 6t1:NotGreaterTilde,ngsim 6ry+mw:NotHumpDownHump,nbump 6rz+mw:NotHumpEqual,nbumpe 6wa:NotLeftTriangle,nltri,ntriangleleft 89b+mw:NotLeftTriangleBar 6wc:NotLeftTriangleEqual,nltrie,ntrianglelefteq 6su:NotLess,nless,nlt 6sw:NotLessEqual,nle,nleq 6t4:NotLessGreater,ntlg 6sq+mw:NotLessLess,nLtv 8e5+mw:NotLessSlantEqual,nleqslant,nles 6t0:NotLessTilde,nlsim 8f6+mw:NotNestedGreaterGreater 8f5+mw:NotNestedLessLess 6tc:NotPrecedes,npr,nprec 8fj+mw:NotPrecedesEqual,npre,npreceq 6w0:NotPrecedesSlantEqual,nprcue 6q4:NotReverseElement,notni,notniva 6wb:NotRightTriangle,nrtri,ntriangleright 89c+mw:NotRightTriangleBar 6wd:NotRightTriangleEqual,nrtrie,ntrianglerighteq 6tr+mw:NotSquareSubset 6w2:NotSquareSubsetEqual,nsqsube 6ts+mw:NotSquareSuperset 6w3:NotSquareSupersetEqual,nsqsupe 6te+6he:NotSubset,nsubset,vnsub 6tk:NotSubsetEqual,nsube,nsubseteq 6td:NotSucceeds,nsc,nsucc 8fk+mw:NotSucceedsEqual,nsce,nsucceq 6w1:NotSucceedsSlantEqual,nsccue 6tb+mw:NotSucceedsTilde 6tf+6he:NotSuperset,nsupset,vnsup 6tl:NotSupersetEqual,nsupe,nsupseteq 6rl:NotTilde,nsim 6ro:NotTildeEqual,nsime,nsimeq 6rr:NotTildeFullEqual,ncong 6rt:NotTildeTilde,nap,napprox 6qs:NotVerticalBar,nmid,nshortmid,nsmid 2kkp:Nscr 5t:Ntilde pp:Nu 9e:OElig 5v:Oacute 5w:Ocirc ta:Ocy 9c:Odblac 2knm:Ofr 5u:Ograve 98:Omacr q1:Omega,ohm pr:Omicron 2kp2:Oopf 6cc:OpenCurlyDoubleQuote,ldquo 6c8:OpenCurlyQuote,lsquo 8d0:Or 2kkq:Oscr 60:Oslash 5x:Otilde 8c7:Otimes 5y:Ouml 6da:OverBar,oline 732:OverBrace 71w:OverBracket,tbrk 730:OverParenthesis 6pu:PartialD,part tb:Pcy 2knn:Pfr py:Phi ps:Pi 4x:PlusMinus,plusmn,pm 6jd:Popf,primes 8fv:Pr 6t6:Precedes,pr,prec 8fj:PrecedesEqual,pre,preceq 6t8:PrecedesSlantEqual,prcue,preccurlyeq 6ta:PrecedesTilde,precsim,prsim 6cz:Prime 6q7:Product,prod 6ql:Proportional,prop,propto,varpropto,vprop 2kkr:Pscr q0:Psi y:QUOT,quot 2kno:Qfr 6je:Qopf,rationals 2kks:Qscr 840:RBarr,drbkarow 4u:REG,circledR,reg 9g:Racute 7vv:Rang 6n4:Rarr,twoheadrightarrow 846:Rarrtl 9k:Rcaron 9i:Rcedil tc:Rcy 6jg:Re,Rfr,real,realpart 6q3:ReverseElement,SuchThat,ni,niv 6ob:ReverseEquilibrium,leftrightharpoons,lrhar 86n:ReverseUpEquilibrium,duhar pt:Rho 7vt:RightAngleBracket,rang,rangle 6mq:RightArrow,ShortRightArrow,rarr,rightarrow,srarr 6p1:RightArrowBar,rarrb 6o4:RightArrowLeftArrow,rightleftarrows,rlarr 6x5:RightCeiling,rceil 7vr:RightDoubleBracket,robrk 865:RightDownTeeVector 6o2:RightDownVector,dharr,downharpoonright 85x:RightDownVectorBar 6x7:RightFloor,rfloor 6ua:RightTee,vdash 6na:RightTeeArrow,map,mapsto 863:RightTeeVector 6ur:RightTriangle,vartriangleright,vrtri 89c:RightTriangleBar 6ut:RightTriangleEqual,rtrie,trianglerighteq 85r:RightUpDownVector 864:RightUpTeeVector 6ny:RightUpVector,uharr,upharpoonright 85w:RightUpVectorBar 6o0:RightVector,rharu,rightharpoonup 85v:RightVectorBar 6jh:Ropf,reals 86o:RoundImplies 6or:Rrightarrow,rAarr 6jf:Rscr,realine 6nl:Rsh,rsh 8ac:RuleDelayed tl:SHCHcy tk:SHcy to:SOFTcy 9m:Sacute 8fw:Sc 9s:Scaron 9q:Scedil 9o:Scirc td:Scy 2knq:Sfr 6mp:ShortUpArrow,UpArrow,uarr,uparrow pv:Sigma 6qg:SmallCircle,compfn 2kp6:Sopf 6qi:Sqrt,radic 7fl:Square,squ,square 6tv:SquareIntersection,sqcap 6tr:SquareSubset,sqsub,sqsubset 6tt:SquareSubsetEqual,sqsube,sqsubseteq 6ts:SquareSuperset,sqsup,sqsupset 6tu:SquareSupersetEqual,sqsupe,sqsupseteq 6tw:SquareUnion,sqcup 2kku:Sscr 6va:Star,sstarf 6vk:Sub,Subset 6ti:SubsetEqual,sube,subseteq 6t7:Succeeds,sc,succ 8fk:SucceedsEqual,sce,succeq 6t9:SucceedsSlantEqual,sccue,succcurlyeq 6tb:SucceedsTilde,scsim,succsim 6q9:Sum,sum 6vl:Sup,Supset 6tf:Superset,sup,supset 6tj:SupersetEqual,supe,supseteq 66:THORN 6jm:TRADE,trade sr:TSHcy ti:TScy 9:Tab pw:Tau 9w:Tcaron 9u:Tcedil te:Tcy 2knr:Tfr 6r8:Therefore,there4,therefore pk:Theta 6e7+6bu:ThickSpace 6bt:ThinSpace,thinsp 6rg:Tilde,sim,thicksim,thksim 6rn:TildeEqual,sime,simeq 6rp:TildeFullEqual,cong 6rs:TildeTilde,ap,approx,asymp,thickapprox,thkap 2kp7:Topf 6hn:TripleDot,tdot 2kkv:Tscr 9y:Tstrok 62:Uacute 6n3:Uarr 85l:Uarrocir su:Ubrcy a4:Ubreve 63:Ucirc tf:Ucy a8:Udblac 2kns:Ufr 61:Ugrave a2:Umacr 2n:UnderBar,lowbar 733:UnderBrace 71x:UnderBracket,bbrk 731:UnderParenthesis 6v7:Union,bigcup,xcup 6tq:UnionPlus,uplus aa:Uogon 2kp8:Uopf 842:UpArrowBar 6o5:UpArrowDownArrow,udarr 6mt:UpDownArrow,updownarrow,varr 86m:UpEquilibrium,udhar 6ud:UpTee,bot,bottom,perp 6n9:UpTeeArrow,mapstoup 6mu:UpperLeftArrow,nwarr,nwarrow 6mv:UpperRightArrow,nearr,nearrow r6:Upsi,upsih px:Upsilon a6:Uring 2kkw:Uscr a0:Utilde 64:Uuml 6uj:VDash 8h7:Vbar sy:Vcy 6uh:Vdash 8h2:Vdashl 6v5:Vee,bigvee,xvee 6c6:Verbar,Vert 6qr:VerticalBar,mid,shortmid,smid 3g:VerticalLine,verbar,vert 7rs:VerticalSeparator 6rk:VerticalTilde,wr,wreath 6bu:VeryThinSpace,hairsp 2knt:Vfr 2kp9:Vopf 2kkx:Vscr 6ui:Vvdash ac:Wcirc 6v4:Wedge,bigwedge,xwedge 2knu:Wfr 2kpa:Wopf 2kky:Wscr 2knv:Xfr pq:Xi 2kpb:Xopf 2kkz:Xscr tr:YAcy sn:YIcy tq:YUcy 65:Yacute ae:Ycirc tn:Ycy 2knw:Yfr 2kpc:Yopf 2kl0:Yscr ag:Yuml t2:ZHcy ah:Zacute al:Zcaron t3:Zcy aj:Zdot pi:Zeta 6js:Zfr,zeetrf 6jo:Zopf,integers 2kl1:Zscr 69:aacute 77:abreve 6ri:ac,mstpos 6ri+mr:acE 6rj:acd 6a:acirc ts:acy 6e:aelig 2kny:afr 68:agrave 6k5:alefsym,aleph q9:alpha 75:amacr 8cf:amalg 6qv:and,wedge 8d1:andand 8d8:andd 8d4:andslope 8d6:andv 6qo:ang,angle 884:ange 6qp:angmsd,measuredangle 888:angmsdaa 889:angmsdab 88a:angmsdac 88b:angmsdad 88c:angmsdae 88d:angmsdaf 88e:angmsdag 88f:angmsdah 6qn:angrt 6v2:angrtvb 87x:angrtvbd 6qq:angsph 70c:angzarr 79:aogon 2kpe:aopf 8ds:apE 8dr:apacir 6ru:ape,approxeq 6rv:apid 13:apos 6d:aring 2kl2:ascr 16:ast,midast 6b:atilde 6c:auml 8b5:awint 8h9:bNot 6rw:backcong,bcong s6:backepsilon,bepsi 6d1:backprime,bprime 6rh:backsim,bsim 6vh:backsimeq,bsime 6v1:barvee 6x1:barwed,barwedge 71y:bbrktbrk tt:bcy 6ce:bdquo,ldquor 88g:bemptyv qa:beta 6k6:beth 6ss:between,twixt 2knz:bfr 7hr:bigcirc,xcirc 8ao:bigodot,xodot 8ap:bigoplus,xoplus 8aq:bigotimes,xotime 8au:bigsqcup,xsqcup 7id:bigstar,starf 7gd:bigtriangledown,xdtri 7g3:bigtriangleup,xutri 8as:biguplus,xuplus 83x:bkarow,rbarr 8a3:blacklozenge,lozf 7g4:blacktriangle,utrif 7ge:blacktriangledown,dtrif 7gi:blacktriangleleft,ltrif 7g8:blacktriangleright,rtrif 74z:blank 7f6:blk12 7f5:blk14 7f7:blk34 7ew:block 1p+6hx:bne 6sh+6hx:bnequiv 6xc:bnot 2kpf:bopf 6vc:bowtie 7dj:boxDL 7dg:boxDR 7di:boxDl 7df:boxDr 7dc:boxH 7dy:boxHD 7e1:boxHU 7dw:boxHd 7dz:boxHu 7dp:boxUL 7dm:boxUR 7do:boxUl 7dl:boxUr 7dd:boxV 7e4:boxVH 7dv:boxVL 7ds:boxVR 7e3:boxVh 7du:boxVl 7dr:boxVr 895:boxbox 7dh:boxdL 7de:boxdR 7bk:boxdl 7bg:boxdr 7dx:boxhD 7e0:boxhU 7cc:boxhd 7ck:boxhu 6u7:boxminus,minusb 6u6:boxplus,plusb 6u8:boxtimes,timesb 7dn:boxuL 7dk:boxuR 7bs:boxul 7bo:boxur 7b6:boxv 7e2:boxvH 7dt:boxvL 7dq:boxvR 7cs:boxvh 7c4:boxvl 7bw:boxvr 4m:brvbar 2kl3:bscr 6dr:bsemi 2k:bsol 891:bsolb 7uw:bsolhsub 6ci:bull,bullet 8fi:bumpE 7b:cacute 6qx:cap 8ck:capand 8cp:capbrcup 8cr:capcap 8cn:capcup 8cg:capdot 6qx+1e68:caps 6dd:caret 8ct:ccaps 7h:ccaron 6f:ccedil 7d:ccirc 8cs:ccups 8cw:ccupssm 7f:cdot 88i:cemptyv 4i:cent 2ko0:cfr uf:chcy 7pv:check,checkmark qv:chi 7gr:cir 88z:cirE jq:circ 6s7:circeq,cire 6nu:circlearrowleft,olarr 6nv:circlearrowright,orarr 79k:circledS,oS 6u3:circledast,oast 6u2:circledcirc,ocir 6u5:circleddash,odash 8b4:cirfnint 8hb:cirmid 88y:cirscir 7kz:clubs,clubsuit 1m:colon 18:comma 1s:commat 6pt:comp,complement 8dp:congdot 2kpg:copf 6jb:copysr 6np:crarr 7pz:cross 2kl4:cscr 8gf:csub 8gh:csube 8gg:csup 8gi:csupe 6wf:ctdot 854:cudarrl 851:cudarrr 6vy:cuepr,curlyeqprec 6vz:cuesc,curlyeqsucc 6nq:cularr,curvearrowleft 859:cularrp 6qy:cup 8co:cupbrcap 8cm:cupcap 8cq:cupcup 6tp:cupdot 8cl:cupor 6qy+1e68:cups 6nr:curarr,curvearrowright 858:curarrm 6vi:curlyvee,cuvee 6vj:curlywedge,cuwed 4k:curren 6r5:cwint 6y5:cylcty 86d:dHar 6cg:dagger 6k8:daleth 6c0:dash,hyphen 83z:dbkarow,rBarr 7j:dcaron tw:dcy 6oa:ddarr,downdownarrows 8dz:ddotseq,eDDot 4w:deg qc:delta 88h:demptyv 873:dfisht 2ko1:dfr 7l2:diamondsuit,diams rh:digamma,gammad 6wi:disin 6v:div,divide 6vb:divideontimes,divonx uq:djcy 6xq:dlcorn,llcorner 6x9:dlcrop 10:dollar 2kph:dopf 6s1:doteqdot,eDot 6rc:dotminus,minusd 6qc:dotplus,plusdo 6u9:dotsquare,sdotb 6xr:drcorn,lrcorner 6x8:drcrop 2kl5:dscr ut:dscy 8ae:dsol 7l:dstrok 6wh:dtdot 7gf:dtri,triangledown 886:dwangle v3:dzcy 7wf:dzigrarr 6h:eacute 8dq:easter 7v:ecaron 6s6:ecir,eqcirc 6i:ecirc 6s5:ecolon,eqcolon ul:ecy 7r:edot 6s2:efDot,fallingdotseq 2ko2:efr 8ey:eg 6g:egrave 8eu:egs,eqslantgtr 8ew:egsdot 8ex:el 73b:elinters 6j7:ell 8et:els,eqslantless 8ev:elsdot 7n:emacr 6px:empty,emptyset,emptyv,varnothing 6bo:emsp13 6bp:emsp14 6bn:emsp 97:eng 6bm:ensp 7t:eogon 2kpi:eopf 6vp:epar 89v:eparsl 8dt:eplus qd:epsi,epsilon s5:epsiv,straightepsilon,varepsilon 1p:equals 6sf:equest,questeq 8e0:equivDD 89x:eqvparsl 6s3:erDot,risingdotseq 86p:erarr 6jz:escr qf:eta 6o:eth 6j:euml 6gc:euro x:excl uc:fcy 7k0:female 1dkz:ffilig 1dkw:fflig 1dl0:ffllig 2ko3:ffr 1dkx:filig 2u+2y:fjlig 7l9:flat 1dky:fllig 7g1:fltns b6:fnof 2kpj:fopf 6vo:fork,pitchfork 8gp:forkv 8b1:fpartint 59:frac12,half 6kz:frac13 58:frac14 6l1:frac15 6l5:frac16 6l7:frac18 6l0:frac23 6l2:frac25 5a:frac34 6l3:frac35 6l8:frac38 6l4:frac45 6l6:frac56 6l9:frac58 6la:frac78 6dg:frasl 6xu:frown,sfrown 2kl7:fscr 8ek:gEl,gtreqqless dx:gacute qb:gamma 8ee:gap,gtrapprox 7z:gbreve 7x:gcirc tv:gcy 81:gdot 8fd:gescc 8e8:gesdot 8ea:gesdoto 8ec:gesdotol 6vv+1e68:gesl 8es:gesles 2ko4:gfr 6k7:gimel ur:gjcy 8eq:glE 8f9:gla 8f8:glj 6sp:gnE,gneqq 8ei:gnap,gnapprox 8eg:gne,gneq 6w7:gnsim 2kpk:gopf 6iy:gscr 8em:gsime 8eo:gsiml 8fb:gtcc 8e2:gtcir 6vr:gtdot,gtrdot 87p:gtlPar 8e4:gtquest 86w:gtrarr 6sp+1e68:gvertneqq,gvnE ui:hardcy 85k:harrcir 6nh:harrw,leftrightsquigarrow 6j3:hbar,hslash,planck,plankv 85:hcirc 7l1:hearts,heartsuit 6cm:hellip,mldr 6ux:hercon 2ko5:hfr 84l:hksearow,searhk 84m:hkswarow,swarhk 6pr:hoarr 6rf:homtht 6nd:hookleftarrow,larrhk 6ne:hookrightarrow,rarrhk 2kpl:hopf 6c5:horbar 2kl9:hscr 87:hstrok 6df:hybull 6l:iacute 6m:icirc u0:icy tx:iecy 4h:iexcl 2ko6:ifr 6k:igrave 8b0:iiiint,qint 6r1:iiint,tint 89o:iinfin 6jt:iiota 8j:ijlig 8b:imacr 8h:imath,inodot 6uv:imof c5:imped 6it:incare 6qm:infin 89p:infintie 6uy:intcal,intercal 8bb:intlarhk 8cc:intprod,iprod up:iocy 8f:iogon 2kpm:iopf qh:iota 5b:iquest 2kla:iscr 6wp:isinE 6wl:isindot 6wk:isins 6wj:isinsv 89:itilde uu:iukcy 6n:iuml 8l:jcirc u1:jcy 2ko7:jfr fr:jmath 2kpn:jopf 2klb:jscr uw:jsercy us:jukcy qi:kappa s0:kappav,varkappa 8n:kcedil u2:kcy 2ko8:kfr 8o:kgreen ud:khcy v0:kjcy 2kpo:kopf 2klc:kscr 84b:lAtail 83y:lBarr 8ej:lEg,lesseqqgtr 86a:lHar 8q:lacute 88k:laemptyv qj:lambda 87l:langd 8ed:lap,lessapprox 4r:laquo 84f:larrbfs 84d:larrfs 6nf:larrlp,looparrowleft 855:larrpl 86r:larrsim 6n6:larrtl,leftarrowtail 8ff:lat 849:latail 8fh:late 8fh+1e68:lates 83w:lbarr 7si:lbbrk 3f:lbrace,lcub 2j:lbrack,lsqb 87f:lbrke 87j:lbrksld 87h:lbrkslu 8u:lcaron 8s:lcedil u3:lcy 852:ldca 86f:ldrdhar 85n:ldrushar 6nm:ldsh 6sk:le,leq 6o7:leftleftarrows,llarr 6vf:leftthreetimes,lthree 8fc:lescc 8e7:lesdot 8e9:lesdoto 8eb:lesdotor 6vu+1e68:lesg 8er:lesges 6vq:lessdot,ltdot 870:lfisht 2ko9:lfr 8ep:lgE 86i:lharul 7es:lhblk ux:ljcy 86j:llhard 7i2:lltri 8w:lmidot 71s:lmoust,lmoustache 6so:lnE,lneqq 8eh:lnap,lnapprox 8ef:lne,lneq 6w6:lnsim 7vw:loang 6pp:loarr 7wc:longmapsto,xmap 6ng:looparrowright,rarrlp 879:lopar 2kpp:lopf 8bx:loplus 8c4:lotimes 6qf:lowast 7gq:loz,lozenge 14:lpar 87n:lparlt 86l:lrhard 6by:lrm 6v3:lrtri 6d5:lsaquo 2kld:lscr 8el:lsime 8en:lsimg 6ca:lsquor,sbquo 8y:lstrok 8fa:ltcc 8e1:ltcir 6vd:ltimes 86u:ltlarr 8e3:ltquest 87q:ltrPar 7gj:ltri,triangleleft 85m:lurdshar 86e:luruhar 6so+1e68:lvertneqq,lvnE 6re:mDDot 4v:macr,strns 7k2:male 7q8:malt,maltese 7fy:marker 8bt:mcomma u4:mcy 6c4:mdash 2koa:mfr 6jr:mho 51:micro 8hc:midcir 6qa:minus 8bu:minusdu 8gr:mlcp 6uf:models 2kpq:mopf 2kle:mscr qk:mu 6uw:multimap,mumap 6vt+mw:nGg 6sr+6he:nGt 6od:nLeftarrow,nlArr 6oe:nLeftrightarrow,nhArr 6vs+mw:nLl 6sq+6he:nLt 6of:nRightarrow,nrArr 6un:nVDash 6um:nVdash 90:nacute 6qo+6he:nang 8ds+mw:napE 6rv+mw:napid 95:napos 7la:natur,natural 8cj:ncap 94:ncaron 92:ncedil 8dp+mw:ncongdot 8ci:ncup u5:ncy 6c3:ndash 6on:neArr 84k:nearhk 6s0+mw:nedot 84o:nesear,toea 2kob:nfr 6ni:nharr,nleftrightarrow 8he:nhpar 6ws:nis 6wq:nisd uy:njcy 6sm+mw:nlE,nleqq 6my:nlarr,nleftarrow 6cl:nldr 2kpr:nopf 4s:not 6wp+mw:notinE 6wl+mw:notindot 6wn:notinvb 6wm:notinvc 6wu:notnivb 6wt:notnivc 8hp+6hx:nparsl 6pu+mw:npart 8b8:npolint 6mz:nrarr,nrightarrow 84z+mw:nrarrc 6n1+mw:nrarrw 2klf:nscr 6tg:nsub 8g5+mw:nsubE,nsubseteqq 6th:nsup 8g6+mw:nsupE,nsupseteqq 6p:ntilde ql:nu z:num 6ja:numero 6br:numsp 6ul:nvDash 83o:nvHarr 6rx+6he:nvap 6uk:nvdash 6sl+6he:nvge 1q+6he:nvgt 89q:nvinfin 83m:nvlArr 6sk+6he:nvle 1o+6he:nvlt 6us+6he:nvltrie 83n:nvrArr 6ut+6he:nvrtrie 6rg+6he:nvsim 6om:nwArr 84j:nwarhk 84n:nwnear 6r:oacute 6s:ocirc u6:ocy 9d:odblac 8c8:odiv 88s:odsold 9f:oelig 88v:ofcir 2koc:ofr kb:ogon 6q:ograve 88x:ogt 88l:ohbar 88u:olcir 88r:olcross 88w:olt 99:omacr qx:omega qn:omicron 88m:omid 2kps:oopf 88n:opar 88p:operp 6qw:or,vee 8d9:ord 6k4:order,orderof,oscr 4q:ordf 56:ordm 6uu:origof 8d2:oror 8d3:orslope 8d7:orv 6w:oslash 6u0:osol 6t:otilde 8c6:otimesas 6u:ouml 6yl:ovbar 52:para 8hf:parsim 8hp:parsl u7:pcy 11:percnt 1a:period 6cw:permil 6cx:pertenk 2kod:pfr qu:phi r9:phiv,straightphi,varphi 7im:phone qo:pi ra:piv,varpi 6j2:planckh 17:plus 8bn:plusacir 8bm:pluscir 8bp:plusdu 8du:pluse 8bq:plussim 8br:plustwo 8b9:pointint 2kpt:popf 4j:pound 8fn:prE 8fr:prap,precapprox 8ft:precnapprox,prnap 8fp:precneqq,prnE 6w8:precnsim,prnsim 6cy:prime 6y6:profalar 6xe:profline 6xf:profsurf 6uo:prurel 2klh:pscr qw:psi 6bs:puncsp 2koe:qfr 2kpu:qopf 6dz:qprime 2kli:qscr 8ba:quatint 1r:quest 84c:rAtail 86c:rHar 6rh+mp:race 9h:racute 88j:raemptyv 87m:rangd 885:range 57:raquo 86t:rarrap 84g:rarrbfs 84z:rarrc 84e:rarrfs 85h:rarrpl 86s:rarrsim 6n7:rarrtl,rightarrowtail 6n1:rarrw,rightsquigarrow 84a:ratail 6ra:ratio 7sj:rbbrk 3h:rbrace,rcub 2l:rbrack,rsqb 87g:rbrke 87i:rbrksld 87k:rbrkslu 9l:rcaron 9j:rcedil u8:rcy 853:rdca 86h:rdldhar 6nn:rdsh 7fx:rect 871:rfisht 2kof:rfr 86k:rharul qp:rho s1:rhov,varrho 6o9:rightrightarrows,rrarr 6vg:rightthreetimes,rthree ka:ring 6bz:rlm 71t:rmoust,rmoustache 8ha:rnmid 7vx:roang 6pq:roarr 87a:ropar 2kpv:ropf 8by:roplus 8c5:rotimes 15:rpar 87o:rpargt 8b6:rppolint 6d6:rsaquo 2klj:rscr 6ve:rtimes 7g9:rtri,triangleright 89a:rtriltri 86g:ruluhar 6ji:rx 9n:sacute 8fo:scE 8fs:scap,succapprox 9t:scaron 9r:scedil 9p:scirc 8fq:scnE,succneqq 8fu:scnap,succnapprox 6w9:scnsim,succnsim 8b7:scpolint u9:scy 6v9:sdot 8di:sdote 6oo:seArr 4n:sect 1n:semi 84p:seswar,tosa 7qu:sext 2kog:sfr 7lb:sharp uh:shchcy ug:shcy 4t:shy qr:sigma qq:sigmaf,sigmav,varsigma 8dm:simdot 8f2:simg 8f4:simgE 8f1:siml 8f3:simlE 6rq:simne 8bo:simplus 86q:simrarr 8c3:smashp 89w:smeparsl 6xv:smile,ssmile 8fe:smt 8fg:smte 8fg+1e68:smtes uk:softcy 1b:sol 890:solb 6yn:solbar 2kpw:sopf 7kw:spades,spadesuit 6tv+1e68:sqcaps 6tw+1e68:sqcups 2klk:sscr 7ie:star 6te:sub,subset 8g5:subE,subseteqq 8fx:subdot 8g3:subedot 8g1:submult 8gb:subnE,subsetneqq 6tm:subne,subsetneq 8fz:subplus 86x:subrarr 8g7:subsim 8gl:subsub 8gj:subsup 7l6:sung 55:sup1 4y:sup2 4z:sup3 8g6:supE,supseteqq 8fy:supdot 8go:supdsub 8g4:supedot 7ux:suphsol 8gn:suphsub 86z:suplarr 8g2:supmult 8gc:supnE,supsetneqq 6tn:supne,supsetneq 8g0:supplus 8g8:supsim 8gk:supsub 8gm:supsup 6op:swArr 84q:swnwar 67:szlig 6xi:target qs:tau 9x:tcaron 9v:tcedil ua:tcy 6xh:telrec 2koh:tfr qg:theta r5:thetasym,thetav,vartheta 72:thorn 5z:times 8c1:timesbar 8c0:timesd 6ye:topbot 8hd:topcir 2kpx:topf 8gq:topfork 6d0:tprime 7g5:triangle,utri 6sc:triangleq,trie 7ho:tridot 8ca:triminus 8c9:triplus 899:trisb 8cb:tritime 736:trpezium 2kll:tscr ue:tscy uz:tshcy 9z:tstrok 86b:uHar 6y:uacute v2:ubrcy a5:ubreve 6z:ucirc ub:ucy a9:udblac 872:ufisht 2koi:ufr 6x:ugrave 7eo:uhblk 6xo:ulcorn,ulcorner 6xb:ulcrop 7i0:ultri a3:umacr ab:uogon 2kpy:uopf qt:upsi,upsilon 6o8:upuparrows,uuarr 6xp:urcorn,urcorner 6xa:urcrop a7:uring 7i1:urtri 2klm:uscr 6wg:utdot a1:utilde 70:uuml 887:uwangle 8h4:vBar 8h5:vBarv 87w:vangrt 6tm+1e68:varsubsetneq,vsubne 8gb+1e68:varsubsetneqq,vsubnE 6tn+1e68:varsupsetneq,vsupne 8gc+1e68:varsupsetneqq,vsupnE tu:vcy 6uz:veebar 6sa:veeeq 6we:vellip 2koj:vfr 2kpz:vopf 2kln:vscr 87u:vzigzag ad:wcirc 8db:wedbar 6s9:wedgeq 6jc:weierp,wp 2kok:wfr 2kq0:wopf 2klo:wscr 2kol:xfr qm:xi 6wr:xnis 2kq1:xopf 2klp:xscr 71:yacute un:yacy af:ycirc uj:ycy 4l:yen 2kom:yfr uv:yicy 2kq2:yopf 2klq:yscr um:yucy 73:yuml ai:zacute am:zcaron tz:zcy ak:zdot qe:zeta 2kon:zfr ty:zhcy 6ot:zigrarr 2kq3:zopf 2klr:zscr 6bx:zwj 6bw:zwnj";
let namedEntities: Record<string, string> | null = null;

function getNamedEntities(): Record<string, string> {
  if (namedEntities !== null) return namedEntities;
  const map: Record<string, string> = Object.create(null);
  for (const group of HTML5_ENTITIES_PACKED.split(" ")) {
    const colon = group.indexOf(":");
    const cpPart = group.slice(0, colon);
    const plus = cpPart.indexOf("+");
    const val =
      plus < 0
        ? String.fromCodePoint(Number.parseInt(cpPart, 36))
        : String.fromCodePoint(
            Number.parseInt(cpPart.slice(0, plus), 36),
            Number.parseInt(cpPart.slice(plus + 1), 36),
          );
    for (const name of group.slice(colon + 1).split(",")) map[name] = val;
  }
  namedEntities = map;
  return map;
}

const INLINE_HTML_OPEN_RE =
  /<[A-Za-z][A-Za-z0-9-]*(?:[ \t\r\n]+[A-Za-z_:][A-Za-z0-9_.:-]*(?:[ \t\r\n]*=[ \t\r\n]*(?:[^ \t\r\n"'=<>`]+|'[^']*'|"[^"]*"))?)*[ \t\r\n]*\/?>/y;
const INLINE_HTML_CLOSE_RE = /<\/[A-Za-z][A-Za-z0-9-]*[ \t\r\n]*>/y;
const AUTOLINK_EMAIL_RE =
  /<([a-zA-Z0-9.#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)*)>/y;
const HTML_BLOCK_TYPE6_RE =
  /^ {0,3}<\/?(?:address|article|aside|base|basefont|blockquote|body|caption|center|col|colgroup|dd|details|dialog|dir|div|dl|dt|fieldset|figcaption|figure|footer|form|frame|frameset|h1|h2|h3|h4|h5|h6|head|header|hr|html|iframe|legend|li|link|main|menu|menuitem|nav|noframes|ol|optgroup|option|p|param|search|section|summary|table|tbody|td|tfoot|th|thead|title|tr|track|ul)(?:[\t >]|\/?>|$)/i;

function stripHeadingWikiLinks(s: string): string {
  const first = s.indexOf("[[");
  if (first < 0) return s;

  const n = s.length;
  let out = "";
  let last = 0;
  let pos = first > 0 && s.charCodeAt(first - 1) === 33 ? first - 1 : first;
  let nextClose = s.indexOf("]", pos);
  let nextBar = s.indexOf("|", pos);

  while (pos < n) {
    const embed = s.charCodeAt(pos) === 33 && s.charCodeAt(pos + 1) === 91 && s.charCodeAt(pos + 2) === 91;
    if (!embed && !(s.charCodeAt(pos) === 91 && s.charCodeAt(pos + 1) === 91)) {
      const nextOpen = s.indexOf("[[", pos + 1);
      if (nextOpen < 0) break;
      pos = nextOpen > last && s.charCodeAt(nextOpen - 1) === 33 ? nextOpen - 1 : nextOpen;
      continue;
    }

    const body = pos + (embed ? 3 : 2);
    if (nextClose < body) nextClose = s.indexOf("]", body);
    if (nextClose < 0) break;
    if (nextClose + 1 >= n || s.charCodeAt(nextClose + 1) !== 93) {
      pos = nextClose + 1;
      continue;
    }
    if (nextClose === body) {
      pos = nextClose + 2;
      continue;
    }

    if (nextBar >= 0 && nextBar < body) nextBar = s.indexOf("|", body);
    const bar = nextBar >= 0 && nextBar < nextClose ? nextBar : -1;
    if (bar === body) {
      pos = body + 1;
      continue;
    }
    if (bar === nextClose - 1) {
      pos = nextClose + 2;
      continue;
    }

    out += s.slice(last, pos) + (bar >= 0 ? s.slice(bar + 1, nextClose) : s.slice(body, nextClose));
    last = nextClose + 2;
    pos = last;
  }
  return last === 0 ? s : out + s.slice(last);
}

function stripHeadingInlineLinks(s: string): string {
  if (!s.includes("](")) return s;
  const n = s.length;
  let out = "";
  let last = 0;
  let pos = s.indexOf("[");
  if (pos < 0) return s;
  let nextClose = s.indexOf("]", pos + 1);
  let nextParen = s.indexOf(")", pos + 1);

  while (pos >= 0 && pos < n) {
    if (nextClose <= pos) nextClose = s.indexOf("]", pos + 1);
    if (nextClose < 0) break;
    if (nextClose + 1 >= n || s.charCodeAt(nextClose + 1) !== 40) {
      pos = s.indexOf("[", nextClose + 1);
      continue;
    }
    if (nextParen < nextClose + 2) nextParen = s.indexOf(")", nextClose + 2);
    if (nextParen < 0) break;

    out += s.slice(last, pos) + s.slice(pos + 1, nextClose);
    last = nextParen + 1;
    pos = s.indexOf("[", last);
  }
  return last === 0 ? s : out + s.slice(last);
}

function isJsWhitespace(s: string, index: number): boolean {
  const code = s.charCodeAt(index);
  return code < 128 ? code === 32 || (code >= 9 && code <= 13) : UNICODE_WS_RE.test(s[index] as string);
}

function stripStrikeHighlight(s: string): string {
  if (!s.includes("~~") && !s.includes("==")) return s;
  const n = s.length;
  let out = "";
  let last = 0;
  let noMoreTilde = false;
  let noMoreEq = false;

  for (let i = 0; i + 4 < n; ) {
    const c = s.charCodeAt(i);
    if (
      ((c === 126 && !noMoreTilde) || (c === 61 && !noMoreEq)) &&
      s.charCodeAt(i + 1) === c &&
      !isJsWhitespace(s, i + 2)
    ) {
      const close = s.indexOf(c === 126 ? "~~" : "==", i + 3);
      if (close < 0) {
        if (c === 126) noMoreTilde = true;
        else noMoreEq = true;
        i++;
        continue;
      }
      let hasLineBreak = false;
      for (let j = i + 2; j < close; j++) {
        const ch = s.charCodeAt(j);
        if (ch === 10 || ch === 13 || ch === 0x2028 || ch === 0x2029) {
          hasLineBreak = true;
          break;
        }
      }
      if (!hasLineBreak) {
        out += s.slice(last, i) + s.slice(i + 2, close);
        last = close + 2;
        i = last;
        continue;
      }
    }
    i++;
  }
  return last === 0 ? s : out + s.slice(last);
}

function classifyFlankChar(s: string, index: number): { ws: boolean; punct: boolean } {
  if (index < 0 || index >= s.length) return { ws: true, punct: false };
  const code = s.charCodeAt(index);
  if (code < 128) {
    return {
      ws: code === 32 || (code >= 9 && code <= 13),
      punct: ASCII_PUNCT[code] === 1,
    };
  }
  const ch = s[index] as string;
  return { ws: UNICODE_WS_RE.test(ch), punct: UNICODE_PUNCT_RE.test(ch) };
}

type ScanLimitKey = "gt" | "comment" | "pi" | "cdata" | "semi";
type ScanLimits = Record<ScanLimitKey, number>;

interface TailLastIndex {
  rparen: number;
  gt: number;
  dquote: number;
  squote: number;
}

function hasCharAtOrAfter(
  s: string,
  ch: string,
  from: number,
  cache: TailLastIndex,
  key: keyof TailLastIndex,
): boolean {
  let last = cache[key];
  if (last === -2) {
    last = s.lastIndexOf(ch);
    cache[key] = last;
  }
  return last >= from;
}

function findCached(s: string, needle: string, from: number, limits: ScanLimits, key: ScanLimitKey): number {
  const cur = limits[key];
  if (cur === -2) return -1;
  if (cur < from) {
    const found = s.indexOf(needle, from);
    limits[key] = found < 0 ? -2 : found;
    return found;
  }
  return cur;
}

function matchAutolinkUri(s: string, pos: number): number {
  const n = s.length;
  let i = pos + 1;
  const first = s.charCodeAt(i);
  if (!((first >= 65 && first <= 90) || (first >= 97 && first <= 122))) return -1;
  for (i++; i < n && i - (pos + 1) < 32; i++) {
    const c = s.charCodeAt(i);
    const ok =
      (c >= 65 && c <= 90) ||
      (c >= 97 && c <= 122) ||
      (c >= 48 && c <= 57) ||
      c === 43 ||
      c === 46 ||
      c === 45;
    if (!ok) break;
  }
  const schemeLen = i - (pos + 1);
  if (schemeLen < 2 || schemeLen > 32 || s.charCodeAt(i) !== 58) return -1;
  for (i++; i < n; i++) {
    const c = s.charCodeAt(i);
    if (c === 62) return i + 1;
    if (c <= 32 || c === 60 || c === 127) return -1;
  }
  return -1;
}

function matchInlineHtml(s: string, pos: number, limits: ScanLimits): number {
  const c1 = s.charCodeAt(pos + 1);
  if (c1 === 33) {
    if (s.startsWith("<!--", pos)) {
      if (s.startsWith("<!-->", pos)) return pos + 5;
      if (s.startsWith("<!--->", pos)) return pos + 6;
      const end = findCached(s, "-->", pos + 4, limits, "comment");
      return end >= 0 ? end + 3 : -1;
    }
    if (s.startsWith("<![CDATA[", pos)) {
      const end = findCached(s, "]]>", pos + 9, limits, "cdata");
      return end >= 0 ? end + 3 : -1;
    }
    const c2 = s.charCodeAt(pos + 2);
    if ((c2 >= 65 && c2 <= 90) || (c2 >= 97 && c2 <= 122)) {
      const end = findCached(s, ">", pos + 2, limits, "gt");
      return end >= 0 ? end + 1 : -1;
    }
    return -1;
  }
  if (c1 === 63) {
    const end = findCached(s, "?>", pos + 2, limits, "pi");
    return end >= 0 ? end + 2 : -1;
  }
  if (findCached(s, ">", pos + 2, limits, "gt") < 0) return -1;
  if (c1 === 47) {
    INLINE_HTML_CLOSE_RE.lastIndex = pos;
    const close = INLINE_HTML_CLOSE_RE.exec(s);
    return close ? pos + close[0].length : -1;
  }
  if ((c1 >= 65 && c1 <= 90) || (c1 >= 97 && c1 <= 122)) {
    INLINE_HTML_OPEN_RE.lastIndex = pos;
    const open = INLINE_HTML_OPEN_RE.exec(s);
    return open ? pos + open[0].length : -1;
  }
  return -1;
}

function decodeEntity(s: string, start: number, limits: ScanLimits): { value: string; end: number } | null {
  const semi = findCached(s, ";", start + 1, limits, "semi");
  if (semi < 0 || semi - start > 32) return null;
  const body = s.slice(start + 1, semi);
  if (body.length === 0) return null;
  if (body.charCodeAt(0) === 35) {
    const isHex = body.charCodeAt(1) === 120 || body.charCodeAt(1) === 88;
    if (!(isHex ? /^#[xX][0-9a-fA-F]{1,6}$/ : /^#\d{1,7}$/).test(body)) return null;
    const cp = Number.parseInt(body.slice(isHex ? 2 : 1), isHex ? 16 : 10);
    const invalid =
      cp < 9 ||
      cp === 11 ||
      (cp > 13 && cp < 32) ||
      (cp > 126 && cp < 160) ||
      (cp > 0xd7ff && cp < 0xe000) ||
      (cp > 0xfdcf && cp < 0xfdf0) ||
      (cp & 0xffff) === 0xffff ||
      (cp & 0xffff) === 0xfffe ||
      cp > 0x10ffff;
    return { value: invalid ? "\ufffd" : String.fromCodePoint(cp), end: semi + 1 };
  }
  const named = getNamedEntities()[body];
  return named !== undefined ? { value: named, end: semi + 1 } : null;
}

function skipLinkWs(s: string, pos: number): number {
  const n = s.length;
  while (pos < n) {
    const c = s.charCodeAt(pos);
    if (c === 32 || c === 9 || c === 10 || c === 13) pos++;
    else break;
  }
  return pos;
}

function isEscapedAsciiPunct(s: string, pos: number): boolean {
  if (pos + 1 >= s.length) return false;
  const next = s.charCodeAt(pos + 1);
  return next < 128 && ASCII_PUNCT[next] === 1;
}

function matchInlineLinkTail(s: string, start: number, tailLast: TailLastIndex): number {
  if (!hasCharAtOrAfter(s, ")", start, tailLast, "rparen")) return -1;
  const n = s.length;
  let pos = skipLinkWs(s, start);
  if (pos < n && s.charCodeAt(pos) === 41) return pos + 1;

  if (s.charCodeAt(pos) === 60) {
    if (!hasCharAtOrAfter(s, ">", pos + 1, tailLast, "gt")) return -1;
    for (pos++; pos < n; pos++) {
      const c = s.charCodeAt(pos);
      if (c === 92 && isEscapedAsciiPunct(s, pos)) pos++;
      else if (c === 60 || c === 10 || c === 13) return -1;
      else if (c === 62) {
        pos++;
        break;
      }
    }
    if (s.charCodeAt(pos - 1) !== 62) return -1;
  } else {
    let parens = 0;
    for (; pos < n; pos++) {
      const c = s.charCodeAt(pos);
      if (c <= 32 || c === 127) break;
      if (c === 92 && isEscapedAsciiPunct(s, pos)) pos++;
      else if (c === 40) {
        if (++parens > 32) return -1;
      } else if (c === 41) {
        if (parens === 0) break;
        parens--;
      }
    }
    if (parens !== 0) return -1;
  }

  const afterDest = pos;
  pos = skipLinkWs(s, pos);
  if (pos < n && s.charCodeAt(pos) === 41) return pos + 1;
  if (pos <= afterDest || pos >= n) return -1;

  const q = s.charCodeAt(pos);
  if (q !== 34 && q !== 39 && q !== 40) return -1;
  if (q === 34 && !hasCharAtOrAfter(s, '"', pos + 1, tailLast, "dquote")) return -1;
  if (q === 39 && !hasCharAtOrAfter(s, "'", pos + 1, tailLast, "squote")) return -1;
  const closeCh = q === 40 ? 41 : q;
  let closed = false;
  for (pos++; pos < n; pos++) {
    const c = s.charCodeAt(pos);
    if (c === 92 && isEscapedAsciiPunct(s, pos)) pos++;
    else if (q === 40 && c === 40) return -1;
    else if (c === closeCh) {
      pos++;
      closed = true;
      break;
    }
  }
  if (!closed) return -1;
  pos = skipLinkWs(s, pos);
  return pos < n && s.charCodeAt(pos) === 41 ? pos + 1 : -1;
}

interface DelimToken {
  kind: "delim";
  char: "*" | "_";
  remLen: number;
  canOpen: boolean;
  canClose: boolean;
  shrunk: boolean;
}

type InlineToken = string | DelimToken | { kind: "code"; value: string };

interface BracketEntry {
  tokenIdx: number;
  isImage: boolean;
  active: boolean;
  delimBottom: number;
}

function processEmphasis(tokens: InlineToken[], delimIndices: number[], bottomDelimIdx: number): void {
  const count = delimIndices.length - bottomDelimIdx;
  if (count <= 0) return;

  const prev = new Int32Array(count);
  const next = new Int32Array(count);
  // Tracks all unfinalized delimiters (including closing-only runs) for inner resolution when an outer pair matches.
  const remPrev = new Int32Array(count);
  const remNext = new Int32Array(count);
  for (let i = 0; i < count; i++) {
    const p = i - 1;
    const nx = i + 1 < count ? i + 1 : -1;
    prev[i] = p;
    next[i] = nx;
    remPrev[i] = p;
    remNext[i] = nx;
  }

  const unlink = (idx: number) => {
    const p = prev[idx] as number;
    const nx = next[idx] as number;
    if (p >= 0) next[p] = nx;
    if (nx >= 0) prev[nx] = p;
  };

  const unlinkRem = (idx: number) => {
    const p = remPrev[idx] as number;
    const nx = remNext[idx] as number;
    if (p >= 0) remNext[p] = nx;
    if (nx >= 0) remPrev[nx] = p;
  };

  const openersBottom = new Int32Array(12).fill(-1);
  let closerIdx = 0;

  while (closerIdx >= 0) {
    const closer = tokens[delimIndices[bottomDelimIdx + closerIdx] as number];
    if (typeof closer !== "object" || closer.kind !== "delim" || closer.remLen === 0 || !closer.canClose) {
      closerIdx = next[closerIdx] as number;
      continue;
    }

    const charSlot = closer.char === "*" ? 0 : 1;
    const bottomKey = charSlot * 6 + (closer.remLen % 3) * 2 + (closer.canOpen ? 1 : 0);
    const minOpener = openersBottom[bottomKey] as number;

    let openerIdx = prev[closerIdx] as number;
    let found = false;
    while (openerIdx > minOpener) {
      const opener = tokens[delimIndices[bottomDelimIdx + openerIdx] as number];
      if (
        typeof opener === "object" &&
        opener.kind === "delim" &&
        opener.remLen > 0 &&
        opener.canOpen &&
        opener.char === closer.char
      ) {
        const oddMatch =
          (opener.canClose || closer.canOpen) &&
          closer.remLen % 3 !== 0 &&
          (opener.remLen + closer.remLen) % 3 === 0;
        if (!oddMatch) {
          found = true;
          break;
        }
      }
      openerIdx = prev[openerIdx] as number;
    }

    if (!found) {
      openersBottom[bottomKey] = prev[closerIdx] as number;
      const nextCloser = next[closerIdx] as number;
      if (!closer.canOpen) unlink(closerIdx);
      closerIdx = nextCloser;
      continue;
    }

    const opener = tokens[delimIndices[bottomDelimIdx + openerIdx] as number] as DelimToken;
    const useDelims = opener.remLen >= 2 && closer.remLen >= 2 ? 2 : 1;
    opener.remLen -= useDelims;
    closer.remLen -= useDelims;

    // Resolve remaining inner delimiters (including closing-only runs) if any were shrunk before splicing them out.
    const firstInner = remNext[openerIdx] as number;
    if (firstInner >= 0 && firstInner !== closerIdx && (remNext[firstInner] as number) !== closerIdx) {
      let hasShrunk = false;
      for (let cur = firstInner; cur >= 0 && cur !== closerIdx; cur = remNext[cur] as number) {
        const innerTok = tokens[delimIndices[bottomDelimIdx + cur] as number];
        if (typeof innerTok === "object" && innerTok.kind === "delim" && innerTok.shrunk) {
          hasShrunk = true;
          break;
        }
      }
      if (hasShrunk) {
        const innerDelims: number[] = [];
        for (let cur = firstInner; cur >= 0 && cur !== closerIdx; cur = remNext[cur] as number) {
          const tokIdx = delimIndices[bottomDelimIdx + cur] as number;
          const innerTok = tokens[tokIdx];
          if (typeof innerTok === "object" && innerTok.kind === "delim" && innerTok.remLen > 0) {
            innerTok.shrunk = false;
            innerDelims.push(tokIdx);
          }
        }
        if (innerDelims.length >= 2) processEmphasis(tokens, innerDelims, 0);
      }
    }

    next[openerIdx] = closerIdx;
    prev[closerIdx] = openerIdx;
    remNext[openerIdx] = closerIdx;
    remPrev[closerIdx] = openerIdx;

    if (opener.remLen === 0) {
      unlink(openerIdx);
      unlinkRem(openerIdx);
    } else {
      opener.shrunk = true;
      const clamp = prev[openerIdx] as number;
      for (let k = charSlot * 6; k < charSlot * 6 + 6; k++) {
        if ((openersBottom[k] as number) >= openerIdx) openersBottom[k] = clamp;
      }
    }
    if (closer.remLen === 0) {
      const nextCloser = next[closerIdx] as number;
      unlink(closerIdx);
      unlinkRem(closerIdx);
      closerIdx = nextCloser;
    } else {
      closer.shrunk = true;
    }
  }

  for (let k = bottomDelimIdx; k < delimIndices.length; k++) {
    const idx = delimIndices[k] as number;
    const tok = tokens[idx];
    if (typeof tok === "object" && tok.kind === "delim") {
      tokens[idx] = tok.remLen > 0 ? tok.char.repeat(tok.remLen) : "";
    }
  }
  delimIndices.length = bottomDelimIdx;
}

function extractParagraphText(text: string): string | null {
  const parts = text.split(/(\r\n|\n|\r)/);
  const kept: string[] = [parts[0] ?? ""];
  for (let i = 1; i < parts.length; i += 2) {
    const line = parts[i + 1] ?? "";
    if (/^[ \t]*$/.test(line)) break;
    if (/^ {0,3}(?:=+|-+)[ \t]*$/.test(line)) return null;
    if (
      /^ {0,3}(?:#{1,6}(?:[ \t]|$)|>|`{3,}(?=[^`]*$)|~{3,}|(?:[-+*]|1[.)])(?:[ \t]+|$)|(?:\*[ \t]*){3,}|(?:-[ \t]*){3,}|(?:_[ \t]*){3,})/.test(
        line,
      ) ||
      /^ {0,3}<(?:pre|script|style|textarea)(?:[\t >]|$)/i.test(line) ||
      /^ {0,3}(?:<!--|<\?|<![A-Za-z]|<!\[CDATA\[)/.test(line) ||
      HTML_BLOCK_TYPE6_RE.test(line)
    ) {
      break;
    }
    kept.push(parts[i] ?? "", line);
  }
  return kept.join("");
}

function indexBacktickRuns(s: string): Map<number, number[]> {
  const runs = new Map<number, number[]>();
  for (let i = 0; i < s.length; ) {
    if (s.charCodeAt(i) !== 96) {
      i++;
      continue;
    }
    const start = i;
    while (i < s.length && s.charCodeAt(i) === 96) i++;
    const len = i - start;
    const list = runs.get(len);
    if (list) list.push(start);
    else runs.set(len, [start]);
  }
  return runs;
}

function stripCodeSpanSpace(code: string): string {
  const len = code.length;
  if (len < 2) return code;
  const first = code.charCodeAt(0);
  const last = code.charCodeAt(len - 1);
  if ((first !== 32 && first !== 10 && first !== 13) || (last !== 32 && last !== 10 && last !== 13))
    return code;
  for (let i = 0; i < len; i++) {
    const c = code.charCodeAt(i);
    if (c !== 32 && c !== 10 && c !== 13) {
      const start = first === 13 && code.charCodeAt(1) === 10 ? 2 : 1;
      const end = last === 10 && code.charCodeAt(len - 2) === 13 ? len - 2 : len - 1;
      return start <= end ? code.slice(start, end) : code;
    }
  }
  return code;
}

function stripTrailingAsciiWs(s: string): string {
  let end = s.length;
  while (end > 0 && (s.charCodeAt(end - 1) === 32 || s.charCodeAt(end - 1) === 9)) end--;
  return end === s.length ? s : s.slice(0, end);
}

function stripCommonMarkInline(s: string): string {
  const n = s.length;
  if (n === 0) return "";

  const tokens: InlineToken[] = [];
  const delimIndices: number[] = [];
  const brackets: BracketEntry[] = [];
  let minActiveBracket = 0;
  const limits: ScanLimits = { gt: -1, comment: -1, pi: -1, cdata: -1, semi: -1 };
  const tailLast: TailLastIndex = { rparen: -2, gt: -2, dquote: -2, squote: -2 };
  let tickRuns: Map<number, number[]> | null = null;
  let tickCursors: Map<number, number> | null = null;

  let pos = 0;
  while (pos < n) {
    const c = s.charCodeAt(pos);

    if (c === 96) {
      let tickLen = 0;
      while (pos + tickLen < n && s.charCodeAt(pos + tickLen) === 96) tickLen++;
      if (tickRuns === null) {
        tickRuns = indexBacktickRuns(s);
        tickCursors = new Map();
      }
      const list = tickRuns.get(tickLen);
      let matchedEnd = -1;
      if (list) {
        let cur = tickCursors?.get(tickLen) ?? 0;
        while (cur < list.length && (list[cur] as number) < pos + tickLen) cur++;
        tickCursors?.set(tickLen, cur);
        if (cur < list.length) {
          matchedEnd = list[cur] as number;
          tickCursors?.set(tickLen, cur + 1);
        }
      }
      if (matchedEnd >= 0) {
        tokens.push({ kind: "code", value: stripCodeSpanSpace(s.slice(pos + tickLen, matchedEnd)) });
        pos = matchedEnd + tickLen;
      } else {
        tokens.push(s.slice(pos, pos + tickLen));
        pos += tickLen;
      }
      continue;
    }

    if (c === 92) {
      if (pos + 1 < n) {
        const next = s.charCodeAt(pos + 1);
        if (next === 10 || next === 13) {
          pos += next === 13 && s.charCodeAt(pos + 2) === 10 ? 3 : 2;
          while (pos < n && (s.charCodeAt(pos) === 32 || s.charCodeAt(pos) === 9)) pos++;
          continue;
        }
        if (next < 128 && ASCII_PUNCT[next] === 1) {
          tokens.push(s[pos + 1] as string);
          pos += 2;
          continue;
        }
      }
      tokens.push("\\");
      pos++;
      continue;
    }

    if (c === 60) {
      if (findCached(s, ">", pos + 1, limits, "gt") > pos) {
        const uriEnd = matchAutolinkUri(s, pos);
        if (uriEnd > pos) {
          tokens.push(s.slice(pos + 1, uriEnd - 1));
          pos = uriEnd;
          continue;
        }
        AUTOLINK_EMAIL_RE.lastIndex = pos;
        const email = AUTOLINK_EMAIL_RE.exec(s);
        if (email?.[1]) {
          tokens.push(email[1]);
          pos += email[0].length;
          continue;
        }
        const htmlEnd = matchInlineHtml(s, pos, limits);
        if (htmlEnd > pos) {
          tokens.push(s.slice(pos, htmlEnd));
          pos = htmlEnd;
          continue;
        }
      }
      tokens.push("<");
      pos++;
      continue;
    }

    if (c === 38) {
      const ent = decodeEntity(s, pos, limits);
      if (ent !== null) {
        tokens.push(ent.value);
        pos = ent.end;
      } else {
        tokens.push("&");
        pos++;
      }
      continue;
    }

    const isImage = c === 33 && s.charCodeAt(pos + 1) === 91;
    if (isImage || c === 91) {
      brackets.push({ tokenIdx: tokens.length, isImage, active: true, delimBottom: delimIndices.length });
      tokens.push(isImage ? "![" : "[");
      pos += isImage ? 2 : 1;
      continue;
    }

    if (c === 93) {
      const opener = brackets.pop();
      if (brackets.length < minActiveBracket) minActiveBracket = brackets.length;
      const tailEnd =
        opener?.active && s.charCodeAt(pos + 1) === 40 ? matchInlineLinkTail(s, pos + 2, tailLast) : -1;
      if (tailEnd < 0 || !opener) {
        tokens.push("]");
        pos++;
        continue;
      }
      if (opener.isImage) {
        tokens.length = opener.tokenIdx;
        delimIndices.length = opener.delimBottom;
      } else {
        processEmphasis(tokens, delimIndices, opener.delimBottom);
        tokens[opener.tokenIdx] = "";
        for (let k = brackets.length - 1; k >= minActiveBracket; k--) {
          const b = brackets[k];
          if (b && !b.isImage) b.active = false;
        }
        minActiveBracket = brackets.length;
      }
      pos = tailEnd;
      continue;
    }

    if (c === 42 || c === 95) {
      const ch = c === 42 ? "*" : "_";
      let runLen = 0;
      while (pos + runLen < n && s.charCodeAt(pos + runLen) === c) runLen++;
      const before = classifyFlankChar(s, pos - 1);
      const after = classifyFlankChar(s, pos + runLen);
      const leftFlanking = !after.ws && (!after.punct || before.ws || before.punct);
      const rightFlanking = !before.ws && (!before.punct || after.ws || after.punct);
      const canOpen = ch === "_" ? leftFlanking && (!rightFlanking || before.punct) : leftFlanking;
      const canClose = ch === "_" ? rightFlanking && (!leftFlanking || after.punct) : rightFlanking;
      if (canOpen || canClose) {
        delimIndices.push(tokens.length);
        tokens.push({ kind: "delim", char: ch, remLen: runLen, canOpen, canClose, shrunk: false });
      } else {
        tokens.push(s.slice(pos, pos + runLen));
      }
      pos += runLen;
      continue;
    }

    if (c === 10 || c === 13) {
      const eol = c === 13 && s.charCodeAt(pos + 1) === 10 ? "\r\n" : (s[pos] as string);
      let trailingSpaces = 0;
      const lastTok = tokens[tokens.length - 1];
      if (typeof lastTok === "string") {
        let j = lastTok.length;
        while (j > 0 && lastTok.charCodeAt(j - 1) === 32) {
          trailingSpaces++;
          j--;
        }
        if (trailingSpaces >= 2) {
          tokens[tokens.length - 1] = lastTok.slice(0, j);
        } else {
          let k = lastTok.length;
          while (k > 0 && (lastTok.charCodeAt(k - 1) === 32 || lastTok.charCodeAt(k - 1) === 9)) k--;
          if (k < lastTok.length) tokens[tokens.length - 1] = lastTok.slice(0, k);
        }
      }
      pos += eol.length;
      while (pos < n && (s.charCodeAt(pos) === 32 || s.charCodeAt(pos) === 9)) pos++;
      if (trailingSpaces < 2) tokens.push(eol);
      continue;
    }

    const start = pos;
    pos++;
    while (pos < n && !(s.charCodeAt(pos) < 128 && INLINE_SPECIAL[s.charCodeAt(pos)] === 1)) pos++;
    tokens.push(s.slice(start, pos));
  }

  processEmphasis(tokens, delimIndices, 0);

  let out = "";
  let pending = "";
  for (const tok of tokens) {
    if (typeof tok === "string") {
      pending += tok;
    } else if (tok.kind === "code") {
      out += stripStrikeHighlight(pending) + tok.value;
      pending = "";
    }
  }
  return out + stripStrikeHighlight(pending);
}

/** Heading text as Obsidian uses it in the anchor: no emphasis or code markup, links by their text. */
export function cleanHeading(text: string): string {
  let hasSpecial = false;
  let hasCaret = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (c < 128) {
      if (HEADING_SPECIAL[c] === 1) {
        hasSpecial = true;
        break;
      }
      if (c === 94) hasCaret = true;
    }
  }
  if (!hasSpecial) {
    const stripped = stripTrailingAsciiWs(text);
    return (hasCaret ? stripped.replace(/\s+\^[A-Za-z0-9-]+$/, "") : stripped).trim();
  }

  let s = text.includes("\0") ? text.replace(/\0/g, "\ufffd") : text;
  s = stripHeadingInlineLinks(stripHeadingWikiLinks(s));
  if (s.includes("\n") || s.includes("\r")) {
    const para = extractParagraphText(s);
    if (para === null) return "";
    s = para;
  }
  return stripCommonMarkInline(stripTrailingAsciiWs(s))
    .replace(/\s+\^[A-Za-z0-9-]+$/, "")
    .trim();
}

/**
 * Tags in the body: `#tag` or `#parent/child` preceded by the start of a line or a space, with at least
 * one letter (Obsidian does not accept a tag made only of digits). Headings (`# `) are not tags.
 */
export function bodyTags(md: string): string[] {
  const skip = mergedCodeRanges(md);
  const out = new Set<string>();
  for (const m of md.matchAll(/(^|[ \t(])#([\p{L}\p{N}_/-]*\p{L}[\p{L}\p{N}_/-]*)/gmu)) {
    const at = (m.index ?? 0) + (m[1] ?? "").length;
    if (inside(skip, at)) continue;
    const tag = (m[2] ?? "").replace(/\/+$/, "").toLowerCase();
    if (tag) out.add(tag);
  }
  return [...out];
}

/**
 * Replaces the links for which `next` returns a new target (and, optionally, new link text), keeping
 * `!` and the anchor; `null` leaves the link as it is. Returns the new markdown and how many links
 * changed. Code and comments stay as they are.
 */
export function rewriteLinks(
  md: string,
  next: (link: WikiLinkRef) => { target: string; linkText?: string | null } | null,
): { md: string; count: number } {
  let out = "";
  let last = 0;
  let count = 0;
  for (const l of parseWikiLinks(md)) {
    const to = l.target ? next(l) : null;
    if (!to) continue;
    const anchor = l.anchor ? `#${l.anchor}` : "";
    const linkText = to.linkText !== undefined ? to.linkText : l.linkText;
    const separator = l.raw.includes("\\|") ? "\\|" : "|";
    out += `${md.slice(last, l.start)}${l.embed ? "!" : ""}[[${to.target}${anchor}${linkText ? `${separator}${linkText}` : ""}]]`;
    last = l.end;
    count++;
  }
  return count ? { md: out + md.slice(last), count } : { md, count: 0 };
}

/** Slug from the title: lowercase, no accents, hyphens. The folder is not part of it. */
export function slugify(title: string): string {
  const s = title
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 80)
    .replace(/-+$/g, "");
  return s || "page";
}

/** The target as it is compared: without the trailing `.md` and trimmed. */
export const stripMd = (t: string) => t.replace(/\.md$/i, "").trim();

export interface LinkPage {
  slug: string;
  title: string;
  folder: string;
  /** Other titles of the page (Obsidian's `aliases`): they also resolve links. */
  aliases?: readonly string[] | null;
  /** A restricted page: in a tie it loses to a page the whole workspace reads. */
  restricted?: boolean;
}

const bySlug = (a: LinkPage, b: LinkPage) => (a.slug < b.slug ? -1 : a.slug > b.slug ? 1 : 0);

const compareLinkPage = (a: LinkPage, b: LinkPage): number =>
  Number(!!a.restricted) - Number(!!b.restricted) || a.folder.length - b.folder.length || bySlug(a, b);

export interface TargetIndex<T extends LinkPage> {
  resolve(target: string): T | undefined;
}

function setBest<T extends LinkPage>(map: Map<string, T>, key: string, page: T): void {
  const prev = map.get(key);
  if (!prev || compareLinkPage(page, prev) < 0) map.set(key, page);
}

/**
 * Builds an index for repeated `resolveTarget` lookups over one readable candidate list.
 * Create a fresh index per viewer and per candidate snapshot; never share across users or renames.
 */
export function createTargetIndex<T extends LinkPage>(pages: readonly T[]): TargetIndex<T> {
  const byExactSlug = new Map<string, T>();
  const byTitle = new Map<string, T>();
  const byFolderTitle = new Map<string, T>();
  const byAlias = new Map<string, T>();
  const byFolderAlias = new Map<string, T>();

  for (const p of pages) {
    setBest(byExactSlug, p.slug, p);
    setBest(byTitle, p.title.toLowerCase(), p);
    if (p.folder) setBest(byFolderTitle, `${p.folder}/${p.title}`.toLowerCase(), p);
    if (p.aliases) {
      for (const a of p.aliases) {
        setBest(byAlias, a.toLowerCase(), p);
        if (p.folder) setBest(byFolderAlias, `${p.folder}/${a}`.toLowerCase(), p);
      }
    }
  }

  return {
    resolve(target: string): T | undefined {
      const raw = stripMd(target);
      const t = raw.toLowerCase();
      if (!t) return undefined;
      return (
        byExactSlug.get(t) ??
        byTitle.get(t) ??
        byFolderTitle.get(t) ??
        byAlias.get(t) ??
        byFolderAlias.get(t) ??
        byExactSlug.get(slugify(raw))
      );
    },
  };
}

/**
 * Resolves a link target: slug, title, folder/title, other title, folder/other title and slug of the text,
 * in that order (an old title kept as an alias also answers under the page's folder).
 * With two candidates at the same step, the page the whole workspace reads wins (a restricted one only
 * when nothing else matches), then the shortest folder (as in Obsidian) and then the slug. The server (page_links table) and the screen use this same function, so both find the same page.
 */
export function resolveTarget<T extends LinkPage>(target: string, pages: readonly T[]): T | undefined {
  const raw = stripMd(target);
  const t = raw.toLowerCase();
  if (!t) return undefined;
  const tries: ((p: T) => boolean)[] = [
    (p) => p.slug === t,
    (p) => p.title.toLowerCase() === t,
    (p) => !!p.folder && `${p.folder}/${p.title}`.toLowerCase() === t,
    (p) => (p.aliases ?? []).some((a) => a.toLowerCase() === t),
    (p) => !!p.folder && (p.aliases ?? []).some((a) => `${p.folder}/${a}`.toLowerCase() === t),
    (p) => p.slug === slugify(raw),
  ];
  for (const ok of tries) {
    let best: T | undefined;
    for (const p of pages) {
      if (ok(p) && (!best || compareLinkPage(p, best) < 0)) best = p;
    }
    if (best) return best;
  }
  return undefined;
}
