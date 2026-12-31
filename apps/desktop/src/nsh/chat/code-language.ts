/**
 * The names, for NSH 0.10.0, of the languages whose coloring rules are those of
 * JavaScript or include them, as its rule files say. To be looked at with each new NSH.
 */
const WITH_JAVASCRIPT = new Set(`
  js mjs cjs javascript htc js.erb
  adp appfile appraisals asa asp berksfile brewfile bsh builder capfile cfc cfm cfml cgi cheffile config.ru cr crystal
  deliverfile dot email eml erb erbsql fastfile fcgi gemfile gemspec gradle groovy guardfile gv gvy haml
  htm htm.j2 html html.eex html.erb html.j2 html.leex html.twig http irbrc java javadoc jbuilder jenkinsfile jsp
  latex lhs ltx markdn markdown mboxz mbx md mdown mediawiki mkd mkdown msg multimarkdown org orgmode
  pc perl php php-template php3 php4 php5 php7 phps phpt phtml pl pm pmc pod podfile podspec prawn purescript purs
  qml qmlproject rabl rails rake rakefile rantfile rb rbx rd rest restructuredtext rhtml rjs rst ruby ruby.rail rxml
  scanfile shtml simplecov skim slim snapfile sql.erb svelte svlt t tex textile thor thorfile twig
  vagrantfile vue wiki wikipedia xhtml xhtml.j2 xml.j2 yaws
`.trim().split(/\s+/));

/** The language to color `code` as. None for code with comments where the coloring rules cannot end. */
export function coloredAs(language: string | undefined, code: string): string | undefined {
  // As NSH reads it: `js,ignore` is `js`.
  const name = language?.trim().split(/[\s,]/, 1)[0]!.toLowerCase();
  return name && WITH_JAVASCRIPT.has(name) && code.includes("/*") ? undefined : language;
}
