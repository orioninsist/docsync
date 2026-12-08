"""Shared DocsSync document and storage policy."""

from __future__ import annotations

import hashlib
import re
from pathlib import Path
from urllib.parse import parse_qsl, urlencode, urlsplit, urlunsplit

NORMALIZE_DOCUMENT = r"""
() => {
  const semanticRoots = Array.from(document.querySelectorAll('main, [role="main"], article'))
    .filter(element => (element.textContent || '').trim() && !element.closest('nav, [role="navigation"]'));
  const outerRoots = semanticRoots.filter(element =>
    !semanticRoots.some(other => other !== element && other.contains(element))
  );
  // Prefer a single meaningful landmark; never silently drop sibling articles.
  const root = outerRoots.length === 1 ? outerRoots[0] : document.body;

  if (!root) return null;

  // Work on a detached copy: the original rendered HTML is archived unchanged.
  const content = root.cloneNode(true);

  content.querySelectorAll('script,style,template,noscript').forEach(
    element => element.remove()
  );

  // Remove explicit UI controls, including non-button copy controls.
  content.querySelectorAll('[aria-label], [title], [data-copy-button]').forEach(element => {
    const label = (element.getAttribute('aria-label') || element.getAttribute('title') || '').trim();
    if (/^(?:copy (?:page|code|link|url)|copied!?|share page)$/i.test(label) ||
        element.hasAttribute('data-copy-button')) {
      element.remove();
    }
  });

  // Recognize navigation containers by their purpose, not a website name.
  // Do not remove generic sidebars: they can contain documentation.
  content.querySelectorAll('[class], [id]').forEach(element => {
    const tokens = ((element.getAttribute('class') || '') + ' ' + element.id)
      .toLowerCase().split(/\s+/);
    if (tokens.some(token => /^(?:(?:site|page|docs|documentation|nav|navigation)[-_](?:header|nav|navigation|sidebar|menu)|(?:language|locale)[-_](?:switcher|selector|picker|menu)|(?:search|navigation)[-_](?:bar|box|input)|sidebar[-_](?:left|right|navigation|nav)|(?:site|page)[-_]footer)$/.test(token)) &&
        !element.querySelector('article, main, [role="main"], pre, table, figure, math')) {
      element.remove();
    }
  });

  // Documentation themes put tiny link/copy icons next to headings. Pandoc
  // otherwise serializes these as enormous data:image/svg+xml Markdown images.
  // Keep large/semantic SVG diagrams and all ordinary documentation images.
  content.querySelectorAll('button').forEach(element => {
    const labels = [
      element.getAttribute('aria-label'),
      element.getAttribute('title'),
      element.textContent,
    ].filter(Boolean);
    if (labels.some(value => /^(?:copy(?: page| code| link| url)?|copied!?|share page)$/i.test(value.trim()))) {
      element.remove();
    }
  });

  // Remove documentation UI chrome without deleting meaningful content.
  content.querySelectorAll(
    'nav, [role="navigation"], [role="tablist"], ' +
    'button[aria-label], button[title], [data-copy-button]'
  ).forEach(element => {
    const label = (
      element.getAttribute('aria-label') ||
      element.getAttribute('title') ||
      element.textContent ||
      ''
    ).trim();
    if (
      element.matches('nav, [role="navigation"], [role="tablist"]') ||
      /^(?:copy(?: page| code| link| url)?|copied!?|share page|expand|collapse)$/i.test(label)
    ) {
      element.remove();
    }
  });

  // Remove recognized documentation UI outside the article content.
  // Keep ordinary footers unless they match the documentation feedback UI.
  content.querySelectorAll('ms-table-of-contents').forEach(
    element => element.remove()
  );

  content.querySelectorAll('footer').forEach(element => {
    if (
      element.querySelector('.feedback-container') &&
      element.querySelector('.two-column-footer')
    ) {
      element.remove();
    }
  });

  // Decorative icon-font ligatures are UI artifacts, not document prose.
  content.querySelectorAll(
    '.material-icons, .material-symbols-outlined, ' +
    '.material-symbols-rounded, .material-symbols-sharp'
  ).forEach(element => element.remove());

  content.querySelectorAll('svg').forEach(svg => {
    const width = (svg.getAttribute('width') || '').trim();
    const height = (svg.getAttribute('height') || '').trim();
    const hidden = svg.getAttribute('aria-hidden') === 'true';
    const iconSized = /^(?:1(?:\.\d+)?em|(?:[1-9]|1\d|2[0-4])(?:px)?)$/.test(width)
      && /^(?:1(?:\.\d+)?em|(?:[1-9]|1\d|2[0-4])(?:px)?)$/.test(height);
    if (hidden || (iconSized && !svg.matches('[role="img"], [aria-label], [aria-labelledby]') && !svg.querySelector('title, desc'))) svg.remove();
  });

  // URLs relative to the website root are broken once the .md file is saved
  // outside the original website. Resolve them before asking Pandoc to write.
  for (const [selector, attribute] of [['a[href]', 'href'], ['img[src]', 'src']]) {
    content.querySelectorAll(selector).forEach(element => {
      const value = element.getAttribute(attribute);
      if (!value || /^(?:data:|javascript:)/i.test(value)) return;
      try {
        const resolved = new URL(value, document.baseURI);
        if (['http:', 'https:'].includes(resolved.protocol)) {
          element.setAttribute(attribute, resolved.href);
        }
      } catch (_) {
        // Leave malformed links untouched instead of destroying their labels.
      }
    });
  }

  // Keep link destinations and labels, but remove browser/UI metadata.
  // Pandoc can then serialize ordinary links as GFM instead of raw HTML.
  content.querySelectorAll('a[href]').forEach(element => {
    for (const attribute of Array.from(element.attributes)) {
      if (attribute.name !== 'href') {
        element.removeAttribute(attribute.name);
      }
    }
  });

  // Preserve Google AI Studio code blocks without Angular UI wrappers.
  content.querySelectorAll('ms-code-block').forEach(widget => {
    const pre = widget.querySelector('pre');
    if (!pre) return;

    const language = (widget.getAttribute('data-test-language') || '')
      .trim().toLowerCase();

    if (/^[a-z0-9_+.#-]+$/.test(language)) {
      const code = pre.querySelector('code');
      if (code) code.className = 'language-' + language;
    }

    widget.replaceWith(pre);
  });

  content.querySelectorAll('pre').forEach(pre => {
    // Some syntax highlighters add copy controls *inside* code containers.
    pre.querySelectorAll('button,[data-copy-button]').forEach(
      element => element.remove()
    );
    const originalCode = pre.querySelector('code');
    const source = originalCode || pre;
    // Remove presentation-only gutters before extracting code text.
    // Work on a clone so the archived page remains unchanged.
    const cleanSource = source.cloneNode(true);
    cleanSource.querySelectorAll(
      '[aria-hidden="true"], ' +
      '.syntax-highlighter-line-numbers, ' +
      '.syntax-highlighter-line-number, ' +
      '.line-numbers-rows, ' +
      '.linenumber, ' +
      '.line-number, ' +
      '.line-numbers, ' +
      '[data-line-number]'
    ).forEach(element => element.remove());
    const codeText = cleanSource.textContent || '';
    const classes = [
      ...(pre.classList || []),
      ...(originalCode ? originalCode.classList : []),
    ];
    const languageClass = classes.find(value =>
      /^language-[a-z0-9_+.#-]+$/i.test(value)
    );
    const declaredLanguage = [
      originalCode?.getAttribute('data-language'),
      originalCode?.getAttribute('data-lang'),
      pre.getAttribute('data-language'),
      pre.getAttribute('data-lang'),
    ].find(value => value && /^[a-z0-9_+.#-]+$/i.test(value.trim()));

    let language = declaredLanguage
      ? declaredLanguage.trim().toLowerCase()
      : languageClass
        ? languageClass.slice('language-'.length).toLowerCase()
        : '';
    if (!language || language === 'astro-code') {
      const trimmed = codeText.trim();
      if (/^[\[{]/.test(trimmed)) {
        try { JSON.parse(trimmed); language = 'json'; } catch (_) {}
      }
      if (!language && /^(?:\$\s*)?(?:curl|wget|npm|npx|pnpm|yarn|pip|uv|git|docker|python\s+-m)\b/m.test(trimmed)) {
        language = 'bash';
      }
    }
    const code = document.createElement('code');
    if (language && language !== 'astro-code') {
      code.className = 'language-' + language;
    }
    code.textContent = codeText;
    pre.replaceChildren(code);
    // Remove UI-only attributes that prevent Pandoc from recognizing code language.
    for (const attribute of Array.from(pre.attributes)) {
      pre.removeAttribute(attribute.name);
    }
    if (language && language !== 'astro-code') {
      pre.className = language;
    }
  });


  // Remove a recognized documentation toolbar without touching page content.
  content.querySelectorAll('.docs-header-actions').forEach(element => {
    const label = (element.textContent || '').trim();
    if (/^(?:copy page|copied!?|share page)$/i.test(label)) {
      element.remove();
    }
  });

  // Remove framework/presentation attributes without removing content.
  for (const element of [content, ...content.querySelectorAll('*')]) {
    for (const attribute of Array.from(element.attributes)) {
      const name = attribute.name;
      if (name === 'class') {
        // Preserve syntax-highlighting language metadata on code elements.
        const language = element.tagName.toLowerCase() === 'code'
          ? Array.from(element.classList).find(value =>
              /^language-[a-z0-9_+.#-]+$/i.test(value)
            )
          : null;
        if (language) {
          element.setAttribute('class', language);
        } else {
          element.removeAttribute('class');
        }
      } else if (
        name === 'style' ||
        name.startsWith('_ngcontent-') ||
        name.startsWith('_nghost-')
      ) {
        element.removeAttribute(name);
      }
    }
  }

  // In non-semantic layouts, remove only recognizable peripheral UI.
  // Require no substantive prose, code, tables or media before pruning.
  content.querySelectorAll('div, aside, section, header, footer').forEach(element => {
    const tokens = ((element.getAttribute('class') || '') + ' ' + element.id)
      .toLowerCase().split(/[^a-z0-9]+/);
    const peripheral = tokens.some(token => ['sidebar', 'navigation', 'navbar', 'backlinks'].includes(token))
      || (tokens.some(token => ['language', 'locale'].includes(token))
        && tokens.some(token => ['menu', 'select', 'selector', 'picker', 'switcher', 'dropdown'].includes(token)));
    if (peripheral && !element.querySelector('p, pre, table, figure, math, video, article, main, [role="main"]')) {
      element.remove();
    }
  });

  // A collection of alternate-language links is navigation, not prose.
  content.querySelectorAll('ul, ol').forEach(element => {
    const links = Array.from(element.querySelectorAll('a[href]'));
    if (links.length < 5 || element.querySelector('p, pre, table, img')) return;
    const paths = links.map(link => {
      try { return new URL(link.getAttribute('href') || '', document.baseURI).pathname; }
      catch (_) { return ''; }
    });
    const localized = paths.filter(path => /^\/[a-z]{2}(?:-[a-z]{2,4})?\//i.test(path));
    const suffixes = new Set(localized.map(path => path.replace(/^\/[^/]+/, '')));
    if (localized.length >= links.length * 0.8 && suffixes.size === 1) element.remove();
  });

  // Preserve callout content in a portable Markdown blockquote.
  content.querySelectorAll('div[callout], div[role="note"], div[role="alert"]').forEach(element => {
    const quote = document.createElement('blockquote');
    quote.append(...Array.from(element.childNodes));
    element.replaceWith(quote);
  });

  // Strip presentation attributes from images, retaining meaningful alt text.
  content.querySelectorAll('img').forEach(element => {
    for (const attribute of Array.from(element.attributes)) {
      if (!['src', 'alt', 'title'].includes(attribute.name)) element.removeAttribute(attribute.name);
    }
  });

  // Unwrap presentation containers without losing their content.
  // Preserve semantic containers and interactive widgets for later handling.
  content.querySelectorAll('div,span').forEach(element => {
    if (!element.parentNode) return;

    const semanticAttributes = [
      'role', 'aria-label', 'aria-labelledby',
      'aria-describedby', 'aria-expanded',
      'contenteditable'
    ];

    const hasSemanticAttributes = semanticAttributes.some(
      name => element.hasAttribute(name)
    );

    if (hasSemanticAttributes) return;

    // tabindex alone is browser focus metadata, not document content.
    // callout-content-text is presentation metadata; retain its children.
    const allowedAttributes = new Set(['tabindex', 'callout-content-text', 'dir', 'src', 'alt', 'width', 'height']);

    const safeToUnwrap = Array.from(element.attributes).every(
      attribute => allowedAttributes.has(attribute.name)
    );

    if (!safeToUnwrap) return;

    element.replaceWith(...Array.from(element.childNodes));
  });

  return content.innerHTML;
}
"""


TRACKING_QUERY_PARAMETERS = {
    "dclid",
    "fbclid",
    "gclid",
    "msclkid",
}


def canonicalize_url(url: str) -> str:
    """Remove non-content URL noise without changing semantic query parameters."""
    parsed = urlsplit(url)
    query = urlencode(
        [
            (key, value)
            for key, value in parse_qsl(parsed.query, keep_blank_values=True)
            if not key.lower().startswith("utm_")
            and key.lower() not in TRACKING_QUERY_PARAMETERS
        ],
        doseq=True,
    )
    return urlunsplit((parsed.scheme, parsed.netloc, parsed.path, query, ""))


def normalize_language(value: str) -> str:
    language = value.strip().lower().replace("_", "-").split("-", 1)[0]
    if len(language) != 2 or not language.isalpha():
        raise ValueError("language must be a two-letter code such as 'en' or 'tr'")
    return language


def url_matches_language(url: str, language: str) -> bool:
    """Reject explicitly different Google-style hl language variants."""
    selected = normalize_language(language)
    query = parse_qsl(urlsplit(url).query, keep_blank_values=True)
    values = [value for key, value in query if key.lower() == "hl"]
    for value in values:
        if not value.strip():
            return False
        try:
            if normalize_language(value) != selected:
                return False
        except ValueError:
            return False
    return True


def hostname_for_url(url: str) -> str:
    parsed = urlsplit(url)
    if not parsed.hostname or parsed.scheme not in {"http", "https"}:
        raise ValueError("start_url must be an absolute HTTP(S) URL")
    return parsed.hostname


def url_is_within_start_scope(start_url: str, candidate_url: str) -> bool:
    """Return True only for the start URL itself or descendants of its path."""
    start = urlsplit(canonicalize_url(start_url))
    candidate = urlsplit(canonicalize_url(candidate_url))

    if candidate.scheme != start.scheme or candidate.netloc != start.netloc:
        return False

    root_path = start.path.rstrip("/")
    candidate_path = candidate.path.rstrip("/")

    if not root_path:
        return True

    return candidate_path == root_path or candidate_path.startswith(root_path + "/")


def site_dirname(start_url: str) -> str:
    parsed = urlsplit(start_url)
    if not parsed.hostname or parsed.scheme not in {"http", "https"}:
        raise ValueError("start_url must be an absolute HTTP(S) URL")

    parts = [parsed.hostname]
    parts.extend(part for part in parsed.path.split("/") if part)
    name = "-".join(parts)
    return re.sub(r"[^a-zA-Z0-9._-]+", "-", name).strip("-")


def default_output_dir(start_url: str) -> Path:
    return Path.cwd() / "output" / site_dirname(start_url)


def default_state_dir(start_url: str) -> Path:
    return Path.cwd() / "state" / site_dirname(start_url)


def output_path(output_dir: Path, url: str) -> Path:
    parsed = urlsplit(url)
    path = parsed.path.strip("/") or "index"
    slug = re.sub(r"[^a-zA-Z0-9._-]+", "-", path).strip("-") or "index"
    url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()[:12]
    return output_dir / f"{slug}-{url_hash}.md"
