/**
 * The languages NSH 0.12.0 colors, by the names it knows, as its rule files say.
 * Code with what is named before them stays plain: there the rules cannot end.
 * To be made anew with each new NSH.
 */
const LANGUAGES: readonly (readonly [plainWith: RegExp | undefined, names: string])[] = [
  // JavaScript, and what includes its rules.
  [/\/\*/, `
    adp appfile appraisals asa asp berksfile brewfile bsh builder capfile cfc cfm cfml cgi cheffile cjs cr crystal deliverfile dot email eml erb
    erbsql fastfile fcgi gemfile gemspec gfm gradle groovy guardfile gv gvy haml htc htm html http irbrc java javadoc javascript jbuilder jenkinsfile js
    jsp latex lhs ltx markdn markdown mboxz mbx md mdown mdx mjs mkd mkdown msg multimarkdown org orgmode pc perl php php-template php3 php4 php5 php7
    phps phpt phtml pl pm pmc pod podfile podspec prawn purescript purs qml qmlproject rabl rails rake rakefile rantfile rb rbx rd rest
    restructuredtext rhtml rjs rst ruby rxml scanfile shtml simplecov skim slim snapfile svelte svlt t tex textile thor thorfile twig vagrantfile vue
    xhtml yaws
  `],
  [/@/, "sbt sc scala"],
  // Includes both.
  [/\/\*|@/, "mediawiki wiki wikipedia"],
  [undefined, `
    actionscript ad ada adb adoc ads apache apacheconf applescript as asciidoc ash asm atom attributes awk bash bat bazel bib bibtex bnsh bnsi build
    bzl c c# c++ cabal cakefile camlp4 cc cfg cl clisp clj cljc cljs clojure cls cm cmake cmakecache cmakecommands cmd cmd-help coffee coffeescript
    commands-builtin-shell-bash comp conf console containerfile cp cpp cpuinfo cpy crontab crypttab cs csharp cson css csv csx cts cxx d dart ddl delphi desktop di
    diff django dml docker dockerfile dos dotenv dpr dtml ebuild eclass edn el elixir elm emakefile env envvars epp erl erlang escript ex exclude exs
    f f# f03 f08 f77 f90 f95 fasl fish for fortran fpp frag fs fsh fshader fsharp fsi fstab fsx geom git-rebase-todo gitattributes gitconfig gitignore
    gitlog glsl gnu gnumakefile gnuplot go golang gp gpl gpr gql graphql graphqls groff group gs gsh gshader gvimrc gyp gypi h h++ haskell hcl help
    hgrc hh hosts hpp hrl hs htaccess htgroups htpasswd hxx inc inf ini inl ipp ipynb ipython j2 javascriptreact jinja jinja2 jl jq json json5 jsonc jsonnet jsx julia
    kotlin kt kts l lean less libjsonnet libsonnet lisp livescript ll llvm lng log ls lsp lua m mac mailmap mak make makefile man manpage matlab
    mediawikerpanel meminfo mesh mk ml mli mll mly mm mtab mts mud namelist nasm nginx nginxconf nim nimble nims ninja nix nsdinc nsh nsi nsis obj-c
    obj-c++ objc objective-c objective-c++ objectivec ocaml ocamllex ocamlmakefile ocamlyacc opml osascript p pas pascal passwd patch pbtxt pip
    pipfile pkgbuild plist plot plt pp properties proto protobuf protodevel prototxt pub puppet pxd pxi py py3 pyi python python3 pyw pyx r racket rahit rcall
    rchit re reg rego resolv resource rgen rint rkt rmiss rng robot rprofile rpy rs rss rust sass scheme scm sconscript sconstruct scss sh shell
    shell-unix-generic shellscript shellsession show-nonprintable sig slakefile sld sml snakefile sol solidity sql ss strace sty styl stylus
    sublime-build sublime-color-scheme sublime-commands sublime-completions sublime-keymap sublime-macro sublime-menu sublime-mousemap sublime-project
    sublime-settings sublime-syntax sublime-theme sv svg svh swift syslog systemverilog tab task tcl terraform tesc tese testbox textpb textproto tf
    tfstate tfvars tld tml toml troff ts tsv tsx typescript typescriptreact url v varlink verilog vert vh vim viml vimrc vpy vs vsh vshader vy vyper
    wgsl wscript wsf x86asm xaml xjb xml xsd xsl xslt yaml yasm yml zig zsh
  `],
];

const KNOWN = new Map(LANGUAGES.flatMap(([plainWith, names]) => names.trim().split(/\s+/).map((name) => [name, { name, plainWith }] as const)));

/** By the first word, also of `ts{1,3}` and `{.python}`. */
const knownAs = (language = "") => KNOWN.get(language.replace(/^\{\.?/, "").split(/[ ,{}]/, 1)[0]!.toLowerCase());

/** The language that a block of code names, if it is one of the list. It is the name in the list and never what the reply says, which could be read in another way. */
export const languageOf = (language?: string) => knownAs(language)?.name;

/** The language in which NSH may color `code`, if any. */
export function coloredAs(language: string | undefined, code: string): string | undefined {
  const known = knownAs(language);
  return known?.plainWith?.test(code) ? undefined : known?.name;
}
