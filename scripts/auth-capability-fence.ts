/** Threat model: accidental misuse and ordinary refactors, plus obvious aliases,
 * re-exports, wrappers and dynamic loading. Capability and consumer identity comes
 * from the TypeScript checker, never an identifier's spelling. Unresolved identity
 * fails closed. Deliberate obfuscation beyond this scope remains code review's job.
 */
import ts from "typescript";
import { dirname, join, normalize, resolve } from "node:path";

export type CapabilityConsumer = {
  module: string;
  export: string;
  argument: number;
  property?: string | undefined;
};
export type CapabilityUseReview = {
  file: string;
  statement: string;
  reason: string;
  bindings?: readonly { name: string; usage: "auth-factory" | "auth-config" }[];
  references?: readonly { local: string; module: string; export: string }[] | undefined;
};
export type CapabilityBoundary = {
  module: string;
  exports: readonly string[];
  callers: Readonly<Record<string, string>>;
  usage?: "auth-factory" | "auth-config" | "direct-call" | undefined;
  consumers?: readonly CapabilityConsumer[] | undefined;
  producers?: readonly { module: string; export: string }[] | undefined;
  reviews?: readonly CapabilityUseReview[] | undefined;
};
export type ModuleAcquisitionReview = { file: string; expression: string; reason: string };
const exported = (node: ts.Node) =>
  ts.canHaveModifiers(node) &&
  Boolean(ts.getModifiers(node)?.some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword));
const sourceRoot = (file: string) => {
  const relative = normalize(file).replace(resolve(process.cwd()) + "/", "");
  return relative.startsWith("apps/") || relative.startsWith("packages/")
    ? resolve(relative.split("/").slice(0, 2).join("/"), "src")
    : resolve("apps/web/src");
};
const options: ts.CompilerOptions = {
  target: ts.ScriptTarget.ESNext,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  jsx: ts.JsxEmit.Preserve,
  allowJs: true,
  esModuleInterop: true,
  skipLibCheck: true,
  types: ["node"],
};
const parsed = new Map<string, { code: string; tree: ts.SourceFile }>();
const referenceSymbol = (checker: ts.TypeChecker, node: ts.Node): ts.Symbol | undefined => {
  if (
    ts.isIdentifier(node) &&
    ts.isShorthandPropertyAssignment(node.parent) &&
    node.parent.name === node
  )
    return checker.getShorthandAssignmentValueSymbol(node.parent);
  if (
    ts.isIdentifier(node) &&
    ts.isExportSpecifier(node.parent) &&
    !node.parent.parent.parent.moduleSpecifier
  )
    return checker.getExportSpecifierLocalTargetSymbol(node.parent);
  return checker.getSymbolAtLocation(node);
};
const isCapabilityDeclaration = (node: ts.Identifier, symbol: ts.Symbol) =>
  symbol.declarations?.some(
    (declaration) =>
      (ts.isFunctionDeclaration(declaration) || ts.isVariableDeclaration(declaration)) &&
      declaration.name === node,
  );
const resolvedModule = (name: string, file: string) =>
  ts.resolveModuleName(
    name,
    resolve(file),
    Object.assign({}, options, {
      baseUrl: process.cwd(),
      paths: { "@/*": [sourceRoot(file) + "/*"] },
    }),
    ts.sys,
  ).resolvedModule;

/** A real compiler program with explicit virtual overlays. Supplied text wins over
 * caller disk text even when its filename exists. Installed files cannot be
 * overlaid. The fence verifies producer and consumer declarations against disk;
 * extra synthetic fixture modules must use nonexistent paths. Share a production Program. */
export function createCapabilityProgram(
  files: readonly string[],
  overrides: ReadonlyMap<string, string> = new Map(),
): ts.Program {
  const overlay = new Map([...overrides].map(([file, code]) => [resolve(file), code]));
  for (const file of overlay.keys())
    if (/[\\/]node_modules[\\/]/.test(file))
      throw new Error("Installed declarations cannot be replaced by an overlay");
  const host = ts.createCompilerHost(options, true);
  const originalExists = host.fileExists.bind(host);
  const originalRead = host.readFile.bind(host);
  const originalDirectoryExists = host.directoryExists?.bind(host);
  host.directoryExists = (directory) =>
    [...overlay.keys()].some((file) => file.startsWith(resolve(directory) + "/")) ||
    Boolean(originalDirectoryExists?.(directory));
  host.fileExists = (file) => overlay.has(resolve(file)) || originalExists(file);
  host.readFile = (file) => overlay.get(resolve(file)) ?? originalRead(file);
  host.getSourceFile = (file, languageVersion) => {
    const code = host.readFile(file);
    if (code === undefined) return undefined;
    const key = resolve(file);
    const cached = parsed.get(key);
    if (cached?.code === code) return cached.tree;
    const tree = ts.createSourceFile(file, code, languageVersion, true);
    parsed.set(key, { code, tree });
    return tree;
  };
  host.resolveModuleNames = (names, containing) =>
    names.map(
      (name) =>
        ts.resolveModuleName(
          name,
          containing,
          Object.assign({}, options, {
            baseUrl: process.cwd(),
            paths: { "@/*": [sourceRoot(containing) + "/*"] },
          }),
          host,
        ).resolvedModule,
    );
  return ts.createProgram({
    rootNames: [...new Set([...files.map((file) => resolve(file)), ...overlay.keys()])],
    options,
    host,
  });
}
const modulePath = (node: ts.Node | undefined, file: string) =>
  !node || !ts.isStringLiteralLike(node)
    ? undefined
    : normalize(
        node.text.startsWith("@/")
          ? join(sourceRoot(file), node.text.slice(2))
          : node.text.startsWith(".")
            ? resolve(dirname(resolve(file)), node.text)
            : node.text,
      )
        .replace(/[?#].*$/, "")
        .replace(/\.[cm]?[jt]sx?$/, "");
const acquisition = (node: ts.Node): node is ts.CallExpression =>
  ts.isCallExpression(node) &&
  (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
    (ts.isIdentifier(node.expression) && node.expression.text === "require"));

/** Loader syntax is closed: only bare require("literal") and import("literal").
 * No computed loader access, loader aliases, module objects or Node loader factories.
 * A property named require on an ordinary domain object is not the global loader. */
export function nonLiteralModuleViolations(
  code: string,
  file: string,
  reviews: readonly ModuleAcquisitionReview[] = [],
): string[] {
  const tree = ts.createSourceFile(file, code, ts.ScriptTarget.Latest, true);
  const failures: string[] = [];
  const visit = (node: ts.Node) => {
    if (
      ts.isIdentifier(node) &&
      node.text === "module" &&
      !(
        (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node) ||
        ((ts.isPropertyAssignment(node.parent) || ts.isPropertySignature(node.parent)) &&
          node.parent.name === node)
      )
    )
      failures.push("module object reference is not permitted");
    if (
      (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) &&
      ts.isIdentifier(node.expression) &&
      node.expression.text === "globalThis" &&
      (ts.isElementAccessExpression(node) || ["require", "module"].includes(node.name.text))
    )
      failures.push("global loader access is not permitted");
    if (ts.isIdentifier(node) && node.text === "require") {
      const p = node.parent;
      const property =
        (ts.isPropertyAccessExpression(p) &&
          p.name === node &&
          !(
            ts.isIdentifier(p.expression) && ["globalThis", "module"].includes(p.expression.text)
          )) ||
        ((ts.isPropertyAssignment(p) || ts.isPropertySignature(p) || ts.isMethodSignature(p)) &&
          p.name === node);
      if (
        !property &&
        !(
          ts.isCallExpression(p) &&
          p.expression === node &&
          p.arguments.length === 1 &&
          p.arguments[0] &&
          ts.isStringLiteralLike(p.arguments[0])
        )
      )
        failures.push("unrecognised require reference");
    }
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      (["node:module", "module"].includes(node.moduleSpecifier.text) ||
        /^(?:\/|file:|https?:)/.test(node.moduleSpecifier.text))
    )
      failures.push("unreviewed module-loader or absolute module acquisition");
    if (
      acquisition(node) &&
      (!node.arguments[0] ||
        !ts.isStringLiteralLike(node.arguments[0]) ||
        node.arguments.length !== 1) &&
      !reviews.some(
        (review) =>
          review.file === file && review.expression === node.getText(tree) && review.reason.trim(),
      )
    )
      failures.push("unreviewed non-literal module acquisition");
    if (
      acquisition(node) &&
      node.arguments[0] &&
      ts.isStringLiteralLike(node.arguments[0]) &&
      (["node:module", "module"].includes(node.arguments[0].text) ||
        /^(?:\/|file:|https?:)/.test(node.arguments[0].text))
    )
      failures.push("unreviewed loader target");
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return failures;
}

type NativeLoaders = {
  signatures: Set<ts.SignatureDeclaration>;
  modules: Set<ts.Symbol>;
  globals: Set<ts.Type>;
};
const nativeLoaders = new WeakMap<ts.Program, NativeLoaders>();
function nativeLoaderReferenceViolations(
  program: ts.Program,
  tree: ts.SourceFile,
  allowed: (node: ts.Node) => boolean = () => false,
): string[] {
  const checker = program.getTypeChecker();
  let registry = nativeLoaders.get(program);
  if (!registry) {
    registry = { signatures: new Set(), modules: new Set(), globals: new Set() };
    const current = registry;
    for (const source of program.getSourceFiles())
      if (/[\\/]@types[\\/]node[\\/](?:module|globals)\.d\.ts$/.test(source.fileName)) {
        const collect = (node: ts.Node) => {
          if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
            const type = checker.getTypeAtLocation(node.name);
            if (node.name.text === "require")
              for (const signature of type.getCallSignatures()) {
                const declaration = signature.getDeclaration();
                if (declaration) current.signatures.add(declaration);
              }
            if (node.name.text === "module") {
              const symbol = type.getSymbol();
              if (symbol) current.modules.add(symbol);
            }
            if (node.name.text === "global") current.globals.add(type);
          }
          if (
            (ts.isClassDeclaration(node) || ts.isInterfaceDeclaration(node)) &&
            node.name?.text === "Module"
          ) {
            const symbol = checker.getSymbolAtLocation(node.name);
            if (symbol) current.modules.add(symbol);
          }
          if (
            ((ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) &&
              ts.isIdentifier(node.name) &&
              node.name.text === "require") ||
            (ts.isFunctionDeclaration(node) && node.name?.text === "createRequire")
          )
            current.signatures.add(node);
          ts.forEachChild(node, collect);
        };
        collect(source);
      }
    nativeLoaders.set(program, registry);
  }
  if (!registry.signatures.size || !registry.modules.size)
    return ["unresolved native loader declarations"];
  const known = registry;
  const failures = new Set<string>();
  const nativeModule = (type: ts.Type): boolean => {
    if (type.isUnion()) return type.types.some(nativeModule);
    const symbol = type.getSymbol();
    return Boolean(symbol && known.modules.has(symbol));
  };
  const nativeCallable = (type: ts.Type) =>
    type.getCallSignatures().some((signature) => known.signatures.has(signature.getDeclaration()));
  const visit = (node: ts.Node) => {
    if (allowed(node)) {
      ts.forEachChild(node, visit);
      return;
    }
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const base = checker.getTypeAtLocation(node.expression);
      if (
        nativeModule(base) ||
        nativeModule(checker.getTypeAtLocation(node)) ||
        nativeCallable(checker.getTypeAtLocation(node)) ||
        (ts.isElementAccessExpression(node) && known.globals.has(base))
      )
        failures.add("native loader or module reference outside the closed grammar");
    }
    if (
      ts.isCallExpression(node) &&
      nativeCallable(checker.getTypeAtLocation(node.expression)) &&
      !(
        ts.isIdentifier(node.expression) &&
        node.expression.text === "require" &&
        node.arguments.length === 1 &&
        node.arguments[0] &&
        ts.isStringLiteralLike(node.arguments[0])
      )
    )
      failures.add("native loader invocation is not a bare literal require");
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return [...failures];
}

export function authCapabilityViolations(
  code: string,
  file: string,
  boundary: CapabilityBoundary,
  suppliedProgram?: ts.Program,
): string[] {
  const roots = [
    file,
    boundary.module,
    ...(boundary.consumers ?? []).flatMap((consumer) => {
      const target =
        consumer.module.startsWith("apps/") || consumer.module.startsWith("packages/")
          ? consumer.module
          : (
              resolvedModule(consumer.module, file) ??
              resolvedModule(consumer.module, boundary.module)
            )?.resolvedFileName;
      return target ? [target] : [];
    }),
  ];
  const program = suppliedProgram ?? createCapabilityProgram(roots, new Map([[file, code]]));
  const tree = program.getSourceFile(resolve(file));
  if (!tree || tree.text !== code) return ["program does not contain the exact supplied source"];
  const checker = program.getTypeChecker();
  const failures = new Set([
    ...nonLiteralModuleViolations(code, file),
    ...nativeLoaderReferenceViolations(program, tree),
  ]);
  const canonical = (symbol: ts.Symbol | undefined): ts.Symbol | undefined => {
    if (!symbol) return undefined;
    try {
      const target =
        symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
      return target.declarations?.length ? target : undefined;
    } catch {
      return undefined;
    }
  };
  const at = (node: ts.Node) => canonical(referenceSymbol(checker, node));
  const trustedDeclaration = (source: ts.SourceFile, path = source.fileName) => {
    const disk = ts.sys.readFile(path);
    if (
      (disk !== undefined && disk !== source.text) ||
      (/[\\/]node_modules[\\/]/.test(path) && disk === undefined)
    )
      failures.add("overlay cannot replace a trusted producer or consumer declaration");
  };
  const moduleSymbol = (name: string) => {
    const path =
      name.startsWith("apps/") || name.startsWith("packages/")
        ? resolve(name)
        : (resolvedModule(name, file) ?? resolvedModule(name, boundary.module))?.resolvedFileName;
    const source = path ? program.getSourceFile(path) : undefined;
    if (source && path) trustedDeclaration(source, path);
    return source ? checker.getSymbolAtLocation(source) : undefined;
  };
  const exportSymbol = (module: ts.Symbol | undefined, name: string) => {
    const symbol = module
      ? canonical(checker.getExportsOfModule(module).find((entry) => entry.name === name))
      : undefined;
    if (symbol)
      for (const declaration of symbol.declarations ?? []) {
        trustedDeclaration(declaration.getSourceFile());
        for (const signature of checker
          .getTypeOfSymbolAtLocation(symbol, declaration)
          .getCallSignatures()) {
          const implementation = signature.getDeclaration();
          if (implementation) trustedDeclaration(implementation.getSourceFile());
        }
      }
    return symbol;
  };
  const producerModule = moduleSymbol(boundary.module);
  const capabilities = new Map<ts.Symbol, "auth-factory" | "auth-config" | "direct-call">();
  for (const name of boundary.exports) {
    const symbol = exportSymbol(producerModule, name);
    if (!symbol) failures.add("unresolved capability declaration");
    else {
      const usage = boundary.usage ?? "auth-factory";
      capabilities.set(symbol, usage);
      const declaration = symbol.valueDeclaration ?? symbol.declarations?.[0];
      if (declaration && usage !== "auth-config")
        for (const signature of checker
          .getTypeOfSymbolAtLocation(symbol, declaration)
          .getCallSignatures()) {
          const implementation = signature.getDeclaration();
          if (
            implementation &&
            (ts.isFunctionDeclaration(implementation) || ts.isFunctionExpression(implementation)) &&
            implementation.name
          ) {
            const target = at(implementation.name);
            if (target) capabilities.set(target, usage);
          }
        }
    }
  }
  const consumers = new Map<ts.Symbol, CapabilityConsumer[]>();
  for (const consumer of boundary.consumers ?? []) {
    const symbol = exportSymbol(moduleSymbol(consumer.module), consumer.export);
    if (!symbol) failures.add("unresolved consumer declaration");
    else consumers.set(symbol, [...(consumers.get(symbol) ?? []), consumer]);
  }
  const printer = ts.createPrinter({ removeComments: true });
  const reviewed = new Set<ts.Node>();
  for (const review of boundary.reviews ?? []) {
    if (review.file !== file) continue;
    const matched: ts.Node[] = [];
    const find = (node: ts.Node) => {
      if (
        ts.isStatement(node) &&
        printer.printNode(ts.EmitHint.Unspecified, node, tree) === review.statement
      )
        matched.push(node);
      ts.forEachChild(node, find);
    };
    find(tree);
    if (!review.reason.trim() || matched.length !== 1) {
      failures.add("reviewed use site changed or duplicated");
      continue;
    }
    for (const statement of matched) {
      reviewed.add(statement);
      for (const reference of review.references ?? []) {
        const expected = exportSymbol(moduleSymbol(reference.module), reference.export);
        if (!expected) failures.add("unresolved reviewed dependency");
        const validate = (node: ts.Node) => {
          if (ts.isIdentifier(node) && node.text === reference.local) {
            const parent = node.parent;
            const key =
              (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
              ((ts.isPropertyAssignment(parent) ||
                ts.isMethodDeclaration(parent) ||
                ts.isPropertySignature(parent)) &&
                parent.name === node);
            if (!key && at(node) !== expected)
              failures.add("reviewed dependency changed symbol identity");
          }
          ts.forEachChild(node, validate);
        };
        validate(statement);
      }
      for (const binding of review.bindings ?? []) {
        const found: ts.Symbol[] = [];
        const search = (node: ts.Node) => {
          if (
            (ts.isVariableDeclaration(node) || ts.isFunctionDeclaration(node)) &&
            node.name &&
            ts.isIdentifier(node.name) &&
            node.name.text === binding.name
          ) {
            const symbol = at(node.name);
            if (symbol) found.push(symbol);
          }
          ts.forEachChild(node, search);
        };
        search(statement);
        if (found.length !== 1) failures.add("unresolved reviewed binding");
        else for (const symbol of found) capabilities.set(symbol, binding.usage);
      }
    }
  }
  const explicitlyReviewed = (node: ts.Node): boolean =>
    reviewed.has(node) || (!ts.isSourceFile(node) && explicitlyReviewed(node.parent));
  const consumerAccepts = (expression: ts.Expression): boolean => {
    let value: ts.Node = expression;
    const unwrap = () => {
      while (ts.isParenthesizedExpression(value.parent) && value.parent.expression === value)
        value = value.parent;
    };
    unwrap();
    while (
      ts.isConditionalExpression(value.parent) &&
      (value.parent.whenTrue === value || value.parent.whenFalse === value)
    )
      value = value.parent;
    let property: string | undefined;
    if (ts.isArrayLiteralExpression(value.parent)) {
      value = value.parent;
      while (
        ts.isConditionalExpression(value.parent) &&
        (value.parent.whenTrue === value || value.parent.whenFalse === value)
      )
        value = value.parent;
      unwrap();
      if (ts.isSpreadElement(value.parent) && ts.isArrayLiteralExpression(value.parent.parent))
        value = value.parent.parent;
    }
    if (
      ts.isPropertyAssignment(value.parent) &&
      value.parent.initializer === value &&
      ts.isIdentifier(value.parent.name) &&
      ts.isObjectLiteralExpression(value.parent.parent)
    ) {
      property = value.parent.name.text;
      value = value.parent.parent;
    }
    const parent = value.parent;
    if (ts.isCallExpression(parent)) {
      const callee = at(parent.expression);
      return Boolean(
        callee &&
        consumers
          .get(callee)
          ?.some(
            (consumer) =>
              consumer.property === property && parent.arguments[consumer.argument] === value,
          ),
      );
    }
    if (
      ts.isVariableDeclaration(parent) &&
      parent.initializer === value &&
      ts.isIdentifier(parent.name) &&
      ts.isVariableDeclarationList(parent.parent) &&
      ts.isVariableStatement(parent.parent.parent) &&
      exported(parent.parent.parent)
    )
      return Boolean(
        boundary.producers?.some(
          (producer) =>
            at(parent.name) === exportSymbol(moduleSymbol(producer.module), producer.export),
        ),
      );
    return false;
  };
  const sameModule = (node: ts.Node | undefined) =>
    node &&
    ts.isStringLiteralLike(node) &&
    ((producerModule && checker.getSymbolAtLocation(node) === producerModule) ||
      modulePath(node, file) === resolve(boundary.module).replace(/\.[cm]?[jt]sx?$/, ""));
  const ownExport = (node: ts.Identifier, symbol: ts.Symbol) => {
    const parent = node.parent;
    return (
      file === boundary.module &&
      ts.isExportSpecifier(parent) &&
      !parent.parent.parent.moduleSpecifier &&
      boundary.exports.some(
        (name) => parent.name.text === name && exportSymbol(producerModule, name) === symbol,
      )
    );
  };
  let acquired = false;
  const visit = (node: ts.Node) => {
    if (
      ts.isImportDeclaration(node) &&
      !node.importClause?.isTypeOnly &&
      sameModule(node.moduleSpecifier)
    ) {
      const clause = node.importClause;
      if (!clause?.namedBindings || !ts.isNamedImports(clause.namedBindings) || clause.name)
        failures.add("capability requires explicit named imports");
      if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings))
        for (const entry of clause.namedBindings.elements) {
          const symbol = at(entry.name);
          if (symbol && capabilities.has(symbol)) {
            acquired = true;
            if (entry.propertyName && entry.propertyName.text !== entry.name.text)
              failures.add("capability import alias");
          } else if (boundary.exports.includes(entry.propertyName?.text ?? entry.name.text))
            failures.add("unresolved capability import");
        }
    }
    if (ts.isExportDeclaration(node) && !node.isTypeOnly && node.moduleSpecifier) {
      const target = checker.getSymbolAtLocation(node.moduleSpecifier);
      const exportsCapability =
        node.exportClause && ts.isNamedExports(node.exportClause)
          ? node.exportClause.elements.some((entry) => {
              const symbol = at(entry.name);
              return Boolean(symbol && capabilities.has(symbol));
            })
          : Boolean(
              target &&
              checker.getExportsOfModule(target).some((entry) => {
                const symbol = canonical(entry);
                return Boolean(symbol && capabilities.has(symbol));
              }),
            );
      if (exportsCapability || (!target && sameModule(node.moduleSpecifier)))
        failures.add("capability re-export");
    }
    if (acquisition(node) && sameModule(node.arguments[0])) {
      const value = ts.isAwaitExpression(node.parent) ? node.parent : node;
      const binding = value.parent;
      const publicOnly =
        ts.isVariableDeclaration(binding) &&
        binding.initializer === value &&
        ts.isObjectBindingPattern(binding.name) &&
        binding.name.elements.every((item) => {
          const key = item.propertyName ?? item.name;
          return (
            !item.dotDotDotToken && ts.isIdentifier(key) && !boundary.exports.includes(key.text)
          );
        });
      if (!publicOnly) failures.add("dynamic capability acquisition");
    }
    if (ts.isIdentifier(node)) {
      const symbol = at(node);
      const usage = symbol ? capabilities.get(symbol) : undefined;
      if (symbol && usage && !isCapabilityDeclaration(node, symbol) && !ownExport(node, symbol)) {
        const parent = node.parent;
        const imported =
          ts.isImportSpecifier(parent) && (parent.name === node || parent.propertyName === node);
        if (imported) {
          acquired = true;
          if (parent.propertyName && parent.propertyName.text !== parent.name.text)
            failures.add("capability import alias");
        } else {
          acquired = true;
          if (usage === "direct-call" && !boundary.callers[file]?.trim())
            failures.add(
              "direct invocation requires a reviewed caller, including the defining module",
            );
          const permitted =
            explicitlyReviewed(node) ||
            (usage === "auth-config"
              ? consumerAccepts(node)
              : ts.isCallExpression(parent) &&
                parent.expression === node &&
                (usage === "direct-call" || consumerAccepts(parent)));
          if (!permitted)
            failures.add(
              `unrecognised capability reference at line ${tree.getLineAndCharacterOfPosition(node.getStart(tree)).line + 1}`,
            );
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(tree);
  if (acquired && !boundary.callers[file]?.trim() && file !== boundary.module)
    failures.add("non-Auth caller");
  return [...failures];
}

/** Exact config exclusions are not runtime escape hatches. The checker follows
 * their module graph and rejects capability definitions, consumers and references.
 * Declaration-only dependency internals do not execute; their entry is still checked.
 */
export function excludedConfigViolations(
  program: ts.Program,
  file: string,
  boundaries: readonly CapabilityBoundary[],
): string[] {
  const checker = program.getTypeChecker();
  const failures = new Set<string>();
  const blocked = new Set<string>();
  const symbols = new Set<ts.Symbol>();
  const canonical = (symbol: ts.Symbol | undefined) => {
    if (!symbol) return undefined;
    try {
      return symbol.flags & ts.SymbolFlags.Alias ? checker.getAliasedSymbol(symbol) : symbol;
    } catch {
      return undefined;
    }
  };
  for (const boundary of boundaries) {
    blocked.add(resolve(boundary.module));
    const tree = program.getSourceFile(resolve(boundary.module));
    const declarationModule = tree ? checker.getSymbolAtLocation(tree) : undefined;
    if (!declarationModule) failures.add("unresolved capability module in excluded-config proof");
    for (const name of boundary.exports) {
      const symbol = canonical(
        declarationModule
          ? checker.getExportsOfModule(declarationModule).find((entry) => entry.name === name)
          : undefined,
      );
      if (symbol?.declarations?.length) symbols.add(symbol);
      else failures.add("unresolved capability symbol in excluded-config proof");
    }
    for (const consumer of boundary.consumers ?? []) {
      const target =
        consumer.module.startsWith("apps/") || consumer.module.startsWith("packages/")
          ? resolve(consumer.module)
          : resolvedModule(consumer.module, boundary.module)?.resolvedFileName;
      if (target) blocked.add(resolve(target));
      else failures.add("unresolved consumer module in excluded-config proof");
    }
  }
  const loaderFactories = new Set<ts.Symbol>();
  for (const ambientModule of checker.getAmbientModules())
    if (['"node:module"', '"module"'].includes(ambientModule.name)) {
      const factory = canonical(
        checker.getExportsOfModule(ambientModule).find((entry) => entry.name === "createRequire"),
      );
      if (factory) loaderFactories.add(factory);
    }
  const loaderSignatures = new Set<ts.SignatureDeclaration>();
  for (const source of program.getSourceFiles())
    if (/[\\/]@types[\\/]node[\\/]module\.d\.ts$/.test(source.fileName)) {
      const collect = (node: ts.Node) => {
        if (
          (ts.isCallSignatureDeclaration(node) &&
            ts.isInterfaceDeclaration(node.parent) &&
            ["Require", "NodeRequire"].includes(node.parent.name.text)) ||
          ((ts.isMethodDeclaration(node) || ts.isMethodSignature(node)) &&
            node.name &&
            ts.isIdentifier(node.name) &&
            node.name.text === "require")
        )
          loaderSignatures.add(node);
        ts.forEachChild(node, collect);
      };
      collect(source);
    }
  const visited = new Set<string>();
  const scan = (tree: ts.SourceFile) => {
    if (visited.has(tree.fileName)) return;
    visited.add(tree.fileName);
    if (blocked.has(resolve(tree.fileName))) {
      failures.add("excluded config reaches a capability definition or consumer");
      return;
    }
    if (tree.isDeclarationFile) return;
    const pathLoaders = new Set<ts.Symbol>();
    const collectLoaders = (node: ts.Node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.initializer &&
        ts.isCallExpression(node.initializer)
      ) {
        const factory = canonical(checker.getSymbolAtLocation(node.initializer.expression));
        const binding = canonical(checker.getSymbolAtLocation(node.name));
        if (factory && binding && loaderFactories.has(factory)) pathLoaders.add(binding);
      }
      ts.forEachChild(node, collectLoaders);
    };
    collectLoaders(tree);
    const approvedNativeSite = (node: ts.Node) => {
      if (
        ts.isPropertyAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === "module" &&
        node.name.text === "exports" &&
        ts.isBinaryExpression(node.parent) &&
        node.parent.left === node &&
        node.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken
      )
        return true;
      if (!ts.isCallExpression(node)) return false;
      const factory = canonical(checker.getSymbolAtLocation(node.expression));
      return Boolean(
        factory &&
        loaderFactories.has(factory) &&
        ts.isVariableDeclaration(node.parent) &&
        node.parent.initializer === node &&
        ts.isIdentifier(node.parent.name) &&
        ts.isVariableDeclarationList(node.parent.parent) &&
        node.parent.parent.flags & ts.NodeFlags.Const,
      );
    };
    for (const failure of nativeLoaderReferenceViolations(program, tree, approvedNativeSite))
      failures.add(failure);
    const visit = (node: ts.Node) => {
      if (ts.isIdentifier(node)) {
        const symbol = canonical(referenceSymbol(checker, node));
        if (symbol && symbols.has(symbol))
          failures.add("excluded config references a capability symbol");
        const parent = node.parent;
        const key =
          (ts.isPropertyAccessExpression(parent) && parent.name === node) ||
          ((ts.isPropertyAssignment(parent) ||
            ts.isPropertySignature(parent) ||
            ts.isMethodSignature(parent)) &&
            parent.name === node);
        const literalCall =
          ts.isCallExpression(parent) &&
          parent.expression === node &&
          parent.arguments.length === 1 &&
          parent.arguments[0] &&
          ts.isStringLiteralLike(parent.arguments[0]);
        const exportsWrite =
          node.text === "module" &&
          ts.isPropertyAccessExpression(parent) &&
          parent.expression === node &&
          parent.name.text === "exports" &&
          ts.isBinaryExpression(parent.parent) &&
          parent.parent.left === parent &&
          parent.parent.operatorToken.kind === ts.SyntaxKind.EqualsToken;
        if (
          !key &&
          ["module", "require", "globalThis", "global"].includes(node.text) &&
          !exportsWrite &&
          !(node.text === "require" && literalCall)
        )
          failures.add("excluded config references a forbidden loader global");
        if (symbol && loaderFactories.has(symbol)) {
          const definition = ts.isImportSpecifier(parent);
          const call =
            ts.isCallExpression(parent) &&
            parent.expression === node &&
            ts.isVariableDeclaration(parent.parent) &&
            parent.parent.initializer === parent &&
            ts.isIdentifier(parent.parent.name) &&
            ts.isVariableDeclarationList(parent.parent.parent) &&
            Boolean(parent.parent.parent.flags & ts.NodeFlags.Const);
          if (!definition && !call) failures.add("excluded config aliases a loader factory");
        }
        if (symbol && pathLoaders.has(symbol)) {
          const definition = ts.isVariableDeclaration(parent) && parent.name === node;
          const resolution =
            ts.isPropertyAccessExpression(parent) &&
            parent.expression === node &&
            parent.name.text === "resolve" &&
            ts.isCallExpression(parent.parent) &&
            parent.parent.expression === parent &&
            parent.parent.arguments.length === 1 &&
            parent.parent.arguments[0] &&
            ts.isStringLiteralLike(parent.parent.arguments[0]);
          if (!definition && !resolution)
            failures.add("excluded config aliases or executes a path-only loader");
        }
      }
      const specifier =
        ts.isImportDeclaration(node) && !node.importClause?.isTypeOnly
          ? node.moduleSpecifier
          : ts.isExportDeclaration(node) && !node.isTypeOnly
            ? node.moduleSpecifier
            : acquisition(node)
              ? node.arguments[0]
              : undefined;
      if (specifier) {
        if (!ts.isStringLiteralLike(specifier))
          failures.add("unresolved dynamic dependency in excluded config");
        else {
          const dependency =
            checker.getSymbolAtLocation(specifier) ??
            checker
              .getAmbientModules()
              .find((entry) => entry.name === JSON.stringify(specifier.text));
          const targets =
            dependency?.declarations?.map((declaration) => declaration.getSourceFile()) ?? [];
          if (!targets.length) {
            const resolved = resolvedModule(specifier.text, tree.fileName)?.resolvedFileName;
            const source = resolved ? program.getSourceFile(resolved) : undefined;
            const virtualPath = modulePath(specifier, tree.fileName);
            if (source) targets.push(source);
            else if (virtualPath)
              for (const candidate of program.getSourceFiles()) {
                const path = resolve(candidate.fileName).replace(/\.[cm]?[jt]sx?$/, "");
                if (path === virtualPath || path === virtualPath + "/index")
                  targets.push(candidate);
              }
          }
          if (!targets.length) failures.add("unresolved dependency in excluded config");
          for (const target of targets) scan(target);
        }
      }
      if (
        ts.isElementAccessExpression(node) &&
        ts.isIdentifier(node.expression) &&
        ["module", "globalThis"].includes(node.expression.text)
      )
        failures.add("computed loader access in excluded config");
      // A loader returned by createRequire may resolve dependency paths, but it
      // may not execute a module from an excluded configuration.
      if (ts.isCallExpression(node)) {
        const signature = checker.getResolvedSignature(node)?.getDeclaration();
        if (
          signature &&
          loaderSignatures.has(signature) &&
          !(
            ts.isIdentifier(node.expression) &&
            node.expression.text === "require" &&
            node.arguments.length === 1 &&
            node.arguments[0] &&
            ts.isStringLiteralLike(node.arguments[0])
          )
        )
          failures.add("excluded config executes a module loader");
        const callee = canonical(checker.getSymbolAtLocation(node.expression));
        if (
          callee?.declarations?.some(
            (declaration) =>
              ts.isVariableDeclaration(declaration) &&
              declaration.initializer &&
              ts.isCallExpression(declaration.initializer) &&
              loaderFactories.has(
                canonical(checker.getSymbolAtLocation(declaration.initializer.expression)) ??
                  callee,
              ),
          )
        )
          failures.add("excluded config executes a custom module loader");
      }
      ts.forEachChild(node, visit);
    };
    visit(tree);
  };
  const entry = program.getSourceFile(resolve(file));
  if (entry) scan(entry);
  else failures.add("excluded config source is unresolved");
  return [...failures];
}
