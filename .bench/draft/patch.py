# From frontend/: puts the drafts into src and teaches the shared parts which window they are in.
import re,shutil,sys
L='src/lib/'
def sub(path,*pairs):
    s=open(L+path).read()
    for a,b in pairs:
        assert a in s,(path,a)
        s=s.replace(a,b)
    open(L+path,'w').write(s)
shutil.copy('../.bench/draft/panelPages.ts',L+'windowing/panelPages.ts')
shutil.copy('../.bench/draft/panelPage.ts',L+'windowing/panelPage.ts')
shutil.copy('../.bench/draft/PanelWindowFrame.svelte',L+'components/windowing/PanelWindowFrame.svelte')
P="$lib/windowing/panelPages"
open(L+'windowing/panelPages.ts','a').write("\nif (typeof window !== 'undefined' && !location.pathname.startsWith('/detached')) rememberListeners();\n")
s=open('src/hooks.client.ts').read(); open('src/hooks.client.ts','w').write(f"import '{P}';\n"+s)
open(L+'actions/portal.ts','w').write(f"""import {{ pageOf }} from '{P}';

export type PortalTarget = HTMLElement | string;

/** Moves an element to the end of its page, or into `target`. */
export function portal(node: HTMLElement, target?: PortalTarget) {{
	const page = pageOf(node);
	const into = (next?: PortalTarget): HTMLElement => (typeof next === 'string' ? page.querySelector<HTMLElement>(next) : next) ?? page.body;
	into(target).appendChild(node);

	return {{
		update(next?: PortalTarget) {{
			const destination = into(next);
			if (destination !== node.parentNode) destination.appendChild(node);
		}},
		destroy() {{
			node.parentNode?.removeChild(node);
		}}
	}};
}}
""")
sub('components/BaseModal.svelte',("portalTarget = (document.fullscreenElement as HTMLElement | null) ?? document.body;","portalTarget = (pressedPage().fullscreenElement as HTMLElement | null) ?? pressedPage().body;"),
  ("import { portal }",f"import {{ pressedPage }} from '{P}';\n\timport {{ portal }}"))
sub('components/context-menu/ContextMenu.svelte',
  ("opener = returnFocus ?? (document.activeElement instanceof HTMLElement ? document.activeElement : null);","page = pressedPage();\n\t\t\topener = returnFocus ?? (page.activeElement as HTMLElement | null);"),
  ("(document.fullscreenElement as HTMLElement | null) ?? document.body","(page.fullscreenElement as HTMLElement | null) ?? page.body"),
  ("const vw = window.innerWidth;\n\t\tconst vh = window.innerHeight;","const { innerWidth: vw, innerHeight: vh } = windowOf(menuElement);"),
  ("menuElement.contains(document.activeElement)","menuElement.contains(page.activeElement)"),
  ("const active = document.activeElement;","const active = page.activeElement;"),
  ("active === document.body","active === page.body"),
  ("function handleOpenChange(isOpen: boolean) {","/** Where it was opened: the main window, or a panel's own. */\n\tlet page = typeof document === 'undefined' ? (null as never) : document;\n\n\tfunction handleOpenChange(isOpen: boolean) {"),
  ("import { portal }",f"import {{ pressedPage, windowOf }} from '{P}';\n\timport {{ portal }}"))
for f in ('components/ui/Tooltip.svelte','components/PrivacyPopover.svelte'):
    s=open(L+f).read()
    s=s.replace("const vw = window.innerWidth;\n\t\tconst vh = window.innerHeight;","const { innerWidth: vw, innerHeight: vh } = windowOf(%s);"%('control' if 'Tooltip' in f else 'anchor ?? pop'))
    a=s.index('function layerFor'); b=s.index('\n\t}\n',a)
    s=s[:a]+s[a:b].replace('document.fullscreenElement','pageOf(control).fullscreenElement').replace('document.body','pageOf(control).body')+s[b:]
    s=s.replace("const active = document.activeElement;","const active = pageOf(element).activeElement;")
    s=s.replace("escapeIsForAnotherSurface(document.activeElement, target)","escapeIsForAnotherSurface(pageOf(target).activeElement, target)")
    i=s.index('\timport ',s.index('<script')); s=s[:i]+f"\timport {{ pageOf, windowOf }} from '{P}';\n"+s[i:]
    open(L+f,'w').write(s)
sub('suggestions/placement.ts',("function screenBounds(): Viewport {\n\tconst view = window.visualViewport;","function screenBounds(node: Node): Viewport {\n\tconst page = windowOf(node), view = page.visualViewport;"),
  ("view?.width ?? window.innerWidth, height: view?.height ?? window.innerHeight","view?.width ?? page.innerWidth, height: view?.height ?? page.innerHeight"),
  ("const viewport = window.visualViewport;","const viewport = windowOf(host).visualViewport;"),("place(screenBounds())","place(screenBounds(host))"),
  ("interface Viewport",f"import {{ windowOf }} from '{P}';\n\ninterface Viewport"))
sub('suggestions/SuggestionList.svelte',("(window.innerHeight - edge)","(windowOf(host).innerHeight - edge)"),("import { followField",f"import {{ windowOf }} from '{P}';\n\timport {{ followField") if "import { followField" in open(L+'suggestions/SuggestionList.svelte').read() else ("<script lang=\"ts\">",f"<script lang=\"ts\">\n\timport {{ windowOf }} from '{P}';"))
sub('actions/modalFocus.ts',("const opener = document.activeElement instanceof HTMLElement ? document.activeElement : null;","const page = pressedPage();\n  const opener = page.activeElement as HTMLElement | null;"),("(document.activeElement as HTMLElement | null)?.closest","(page.activeElement as HTMLElement | null)?.closest"),("items.indexOf(document.activeElement as HTMLElement)","items.indexOf(page.activeElement as HTMLElement)"),
  ("/** Shared modal focus",f"import {{ pressedPage }} from '{P}';\n\n/** Shared modal focus"))
sub('components/UserPopoutImpl.svelte',("if (nextDetached) document.body.appendChild(node);","if (nextDetached) pageOf(node).body.appendChild(node);"))
s=open(L+'components/UserPopoutImpl.svelte').read(); a=s.index('function calculatePosition'); b=s.index('\n\t}\n',a)
s=s[:a]+s[a:b].replace('window.inner','windowOf(anchorElement).inner')+s[b:]; s=s.replace("<script lang=\"ts\">",f"<script lang=\"ts\">\n\timport {{ pageOf, windowOf }} from '{P}';",1); open(L+'components/UserPopoutImpl.svelte','w').write(s)
print('patched')
