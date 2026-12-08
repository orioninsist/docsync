import { createHash, randomUUID } from 'node:crypto';
import { mkdir, open, readFile, rename, rm, unlink } from 'node:fs/promises';
import path from 'node:path';
import { PlaywrightCrawler, RequestQueueV1, RobotsTxtFile, SitemapRequestList } from 'crawlee';
import { execFileSync } from 'node:child_process';
import { archiveHtml } from './html_archive.js';

type Manifest = Record<string, { content_hash: string; filename: string }>;

type Checkpoint = {
  version: number;
  status: 'running' | 'complete';
  engine: 'typescript';
  start_url: string;
  language: string;
};

function arg(name: string, fallback?: string): string {
  const index = process.argv.indexOf(name);
  if (index >= 0 && process.argv[index + 1]) return process.argv[index + 1];
  if (fallback !== undefined) return fallback;
  throw new Error(`missing ${name}`);
}

function normalizeLanguage(value: string): string {
  const language = value.trim().toLowerCase().replace('_', '-').split('-', 1)[0];
  if (!/^[a-z]{2}$/.test(language)) {
    throw new Error("language must be a two-letter code such as 'en' or 'tr'");
  }
  return language;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

const TRACKING_QUERY_PARAMETERS = new Set([
  'dclid',
  'fbclid',
  'gclid',
  'msclkid',
]);

function canonicalizeUrl(rawUrl: string): string {
  const url = new URL(rawUrl);
  url.hash = '';

  for (const key of [...url.searchParams.keys()]) {
    const normalizedKey = key.toLowerCase();
    if (normalizedKey.startsWith('utm_') || TRACKING_QUERY_PARAMETERS.has(normalizedKey)) {
      url.searchParams.delete(key);
    }
  }

  return url.toString();
}

function urlIsWithinStartScope(startUrl: string, candidateUrl: string): boolean {
  const start = new URL(canonicalizeUrl(startUrl));
  const candidate = new URL(canonicalizeUrl(candidateUrl));

  if (candidate.protocol !== start.protocol || candidate.host !== start.host) {
    return false;
  }

  const rootPath =
    start.pathname === '/' ? '' : start.pathname.replace(/\/+$/, '');
  const candidatePath =
    candidate.pathname === '/' ? '' : candidate.pathname.replace(/\/+$/, '');

  if (!rootPath) {
    return true;
  }

  return candidatePath === rootPath || candidatePath.startsWith(`${rootPath}/`);
}



function urlMatchesLanguage(rawUrl: string, language: string): boolean {
  const selected = normalizeLanguage(language);
  const values = [...new URL(rawUrl).searchParams.entries()]
    .filter(([key]) => key.toLowerCase() === 'hl')
    .map(([, value]) => value);

  return values.every((value) => {
    if (!value.trim()) return false;
    try {
      return normalizeLanguage(value) === selected;
    } catch {
      return false;
    }
  });
}


function outputPath(outputDir: string, url: string): string {
  const parsed = new URL(url);
  const raw = parsed.pathname.replace(/^\/+|\/+$/g, '') || 'index';
  const slug = raw.replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^-+|-+$/g, '') || 'index';
  return path.join(outputDir, `${slug}-${sha256(url).slice(0, 12)}.md`);
}


async function atomicWrite(file: string, content: string): Promise<void> {
  await mkdir(path.dirname(file), { recursive: true });
  const temporary = path.join(
    path.dirname(file),
    `.${path.basename(file)}.${randomUUID()}.tmp`,
  );

  try {
    const handle = await open(temporary, 'wx');
    try {
      await handle.writeFile(content, 'utf8');
      await handle.sync();
    } finally {
      await handle.close();
    }
    await rename(temporary, file);
  } finally {
    await unlink(temporary).catch((error: NodeJS.ErrnoException) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}

async function loadManifest(file: string): Promise<Manifest> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Manifest;
  } catch {
    return {};
  }
}

async function saveManifest(file: string, manifest: Manifest): Promise<void> {
  await atomicWrite(file, JSON.stringify(manifest, null, 2) + '\n');
}

async function loadCheckpoint(file: string): Promise<Partial<Checkpoint>> {
  try {
    return JSON.parse(await readFile(file, 'utf8')) as Partial<Checkpoint>;
  } catch {
    return {};
  }
}

async function saveCheckpoint(file: string, checkpoint: Checkpoint): Promise<void> {
  await atomicWrite(file, JSON.stringify(checkpoint, null, 2) + '\n');
}

async function prepareCrawlStorage(
  stateDir: string,
  startUrl: string,
  language: string,
  restart: boolean,
): Promise<{ storageDir: string; checkpointFile: string; resume: boolean }> {
  const crawlDir = path.join(stateDir, 'crawl', 'typescript');
  const storageDir = path.join(crawlDir, 'storage');
  const checkpointFile = path.join(crawlDir, 'checkpoint.json');
  const checkpoint = await loadCheckpoint(checkpointFile);

  const resume =
    !restart &&
    checkpoint.version === 1 &&
    checkpoint.status === 'running' &&
    checkpoint.start_url === startUrl &&
    checkpoint.language === language;

  if (!resume) {
    await rm(storageDir, { recursive: true, force: true });
  }

  await mkdir(storageDir, { recursive: true });
  await saveCheckpoint(checkpointFile, {
    version: 1,
    status: 'running',
    engine: 'typescript',
    start_url: startUrl,
    language,
  });

  return { storageDir, checkpointFile, resume };
}

function toGfm(html: string): string {
  if (!html.trim()) {
    throw new Error('Empty HTML input');
  }

  const markdown = execFileSync(
    'pandoc',
    ['--from=html', '--to=gfm-raw_html', '--wrap=none'],
    {
      input: html,
      encoding: 'utf8',
      timeout: 120_000,
      maxBuffer: 64 * 1024 * 1024,
    },
  ).trim();

  if (!markdown) {
    throw new Error('Pandoc produced empty Markdown');
  }

  const validator = process.env.DOCSYNC_GFM_VALIDATOR || 'docsync-gfm-validator';
  execFileSync(validator, [], {
    input: markdown,
    encoding: 'utf8',
    timeout: 120_000,
    maxBuffer: 64 * 1024 * 1024,
  });

  return markdown;
}

const startUrl = process.argv[2];
if (!startUrl || startUrl.startsWith('-')) throw new Error('start URL is required');

const language = normalizeLanguage(arg('--language', 'en'));
const headful = process.argv.includes('--headful');
const restart = process.argv.includes('--restart');
const maxRequestsRaw = process.argv.includes('--max-requests') ? arg('--max-requests') : undefined;
const maxRequestsPerCrawl = maxRequestsRaw === undefined ? undefined : Number.parseInt(maxRequestsRaw, 10);
if (maxRequestsPerCrawl !== undefined && (!Number.isInteger(maxRequestsPerCrawl) || maxRequestsPerCrawl < 1)) {
  throw new Error('--max-requests must be a positive integer');
}
const crawlStrategy = arg('--crawl-strategy', 'same-origin') as 'same-origin' | 'same-hostname' | 'same-domain';
if (!['same-origin', 'same-hostname', 'same-domain'].includes(crawlStrategy)) {
  throw new Error('--crawl-strategy must be same-origin, same-hostname, or same-domain');
}
const discoverSitemap = !process.argv.includes('--no-sitemap');
const outputDir = path.resolve(arg('--output-dir'));
const stateDir = path.resolve(arg('--state-dir'));
const hostname = new URL(startUrl).hostname;
const manifestFile = path.join(stateDir, `${hostname}.json`);

await mkdir(outputDir, { recursive: true });
await mkdir(stateDir, { recursive: true });

const { storageDir: crawlStorage, checkpointFile, resume } =
  await prepareCrawlStorage(stateDir, startUrl, language, restart);

process.env.CRAWLEE_STORAGE_DIR = crawlStorage;
process.env.CRAWLEE_PURGE_ON_START = resume ? 'false' : 'true';

const manifest = await loadManifest(manifestFile);
const counters = { processed: 0, saved: 0, unchanged: 0, removed: 0 };
const seenUrls = new Set<string>();
let outputWrite = Promise.resolve();

const queue = await RequestQueueV1.open('docsync');

{
  const sitemapSources = new Set<string>();

  if (discoverSitemap) {
    try {
      const robots = await RobotsTxtFile.find(startUrl);
      for (const url of robots.getSitemaps({ enqueueStrategy: crawlStrategy })) {
        sitemapSources.add(url);
      }
    } catch (error) {
      console.warn('Unable to discover sitemaps from robots.txt:', error);
    }

    sitemapSources.add(
      new URL('/sitemap.xml', new URL(startUrl).origin).toString(),
    );
  }

  const sitemapRequestList = discoverSitemap
    ? await SitemapRequestList.open({
        sitemapUrls: [...sitemapSources],
        enqueueStrategy: crawlStrategy,
        regexps: [
          new RegExp(
            `^${new URL(startUrl).origin.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}${new URL(startUrl).pathname.replace(/\/+$/, '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?:/|\\?|$)`,
          ),
        ],
        exclude: [
          new RegExp(
            `[?&]hl=(?!${language}(?:[-_][a-zA-Z]+)?(?:&|$))[^&#]*`,
            'i',
          ),
        ],
        persistStateKey: 'DOCSYNC_SITEMAP_REQUEST_LIST',
      })
    : undefined;

  const crawler = new PlaywrightCrawler({
    requestQueue: queue,
    ...(sitemapRequestList ? { requestList: sitemapRequestList } : {}),
    headless: !headful,
    launchContext: {
      useIncognitoPages: headful,
    },
    minConcurrency: 1,
    maxConcurrency: 2,
    maxRequestsPerMinute: 20,
    ...(maxRequestsPerCrawl === undefined ? {} : { maxRequestsPerCrawl }),
    maxRequestRetries: 2,
    respectRobotsTxtFile: true,
    experiments: {
      requestLocking: false,
    },

    async requestHandler({ request, page, enqueueLinks }) {
      const requestedUrl = canonicalizeUrl(request.loadedUrl ?? request.url);
      const originalUrl = canonicalizeUrl(request.url);
      const isStartRequest = originalUrl === canonicalizeUrl(startUrl);

      if (
        !isStartRequest &&
        (!urlIsWithinStartScope(startUrl, requestedUrl) ||
          !urlMatchesLanguage(requestedUrl, language))
      ) {
        return;
      }

      await page.locator('main, article, body').first().waitFor({ state: 'attached', timeout: 5000 });

      // Wait for client-rendered documentation before archiving.
      await page.waitForFunction(
        () => {
          const heading = document.querySelector('h1');
          return heading && heading.innerText.trim().length > 0;
        },
        { timeout: 30000 },
      );

      await page.evaluate(async () => {
        const deadline = Date.now() + 30000;
        let previous = '';
        let stableSince = Date.now();

        while (Date.now() < deadline) {
          const snapshot = document.body.innerHTML;
          if (snapshot !== previous) {
            previous = snapshot;
            stableSince = Date.now();
          } else if (Date.now() - stableSince >= 3000) {
            return;
          }
          await new Promise(resolve => setTimeout(resolve, 500));
        }

        throw new Error('Document DOM did not stabilize within 30 seconds');
      });

      const pageLanguage = await page.evaluate(
        () => document.documentElement.lang || '',
      );
      const shouldProcess =
        !pageLanguage || normalizeLanguage(pageLanguage) === language;

      if (shouldProcess) {
        const originalHtml = await page.content();
        await archiveHtml(originalHtml, stateDir);
      }

      const html = shouldProcess ? await page.evaluate(() => {

          const semanticRoots = Array.from(document.querySelectorAll('main, [role="main"], article'))
    .filter(element => (element.textContent || '').trim() && !element.closest('nav, [role="navigation"]'));
  const outerRoots = semanticRoots.filter(element =>
    !semanticRoots.some(other => other !== element && other.contains(element))
  );
  // Prefer a single meaningful landmark; never silently drop sibling articles.
  const root = outerRoots.length === 1 ? outerRoots[0] : document.body;

          if (!root) return null;

          // Work on a detached copy: the original rendered HTML is archived unchanged.
          const content = root.cloneNode(true) as HTMLElement;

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
    ].filter((value) => value !== null);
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

  // Remove recognized documentation UI before stripping CSS classes.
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

          // Keep link destinations while removing UI metadata.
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
            const codeText = source.textContent || '';
            const classes = [
              ...Array.from(pre.classList),
              ...(originalCode ? Array.from(originalCode.classList) : []),
            ];
            const languageClass = classes.find(value =>
              /^language-[a-z0-9_+.#-]+$/i.test(value)
            );
            let language = languageClass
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
  // Preserve semantic containers and interactive widgets.
  content.querySelectorAll('div,span').forEach(element => {
    if (!element.parentNode) return;

    const semanticAttributes = [
      'role', 'aria-label', 'aria-labelledby',
      'aria-describedby', 'aria-expanded',
      'contenteditable'
    ];

    if (semanticAttributes.some(name => element.hasAttribute(name))) return;

    const allowedAttributes = new Set(['tabindex', 'callout-content-text', 'dir', 'src', 'alt', 'width', 'height']);
    const safeToUnwrap = Array.from(element.attributes).every(
      attribute => allowedAttributes.has(attribute.name)
    );

    if (!safeToUnwrap) return;
    element.replaceWith(...Array.from(element.childNodes));
  });

  return content.innerHTML;
      }) : null;

      const markdown = html ? toGfm(html) : '';

      if (markdown) {
        const url = canonicalizeUrl(request.loadedUrl ?? request.url);
        outputWrite = outputWrite.then(async () => {
        seenUrls.add(url);
        const markdownWithSource = `> Source: ${url}\n\n${markdown}`;
        const digest = sha256(markdownWithSource);
        const target = outputPath(outputDir, url);
        const previous = manifest[url];
        let exists = true;
        try {
          await readFile(target);
        } catch {
          exists = false;
        }

        counters.processed += 1;
        if (exists && previous?.content_hash === digest) {
          counters.unchanged += 1;
        } else {
          await mkdir(path.dirname(target), { recursive: true });
          await atomicWrite(target, markdownWithSource + '\n');
          counters.saved += 1;
        }

          manifest[url] = {
            content_hash: digest,
            filename: path.basename(target),
          };
          await saveManifest(manifestFile, manifest);
        });
        await outputWrite;
      }

      await enqueueLinks({
        strategy: crawlStrategy,
        waitForAllRequestsToBeAdded: true,
        transformRequestFunction: (request) => {
          const url = canonicalizeUrl(request.url);
          if (!urlIsWithinStartScope(startUrl, url) || !urlMatchesLanguage(url, language)) {
            return false;
          }
          request.url = url;
          return request;
        },
      });
    },
  });

  const statistics = await crawler.run([canonicalizeUrl(startUrl)]);
  await outputWrite;

  const stoppedAtRequestLimit =
    maxRequestsPerCrawl !== undefined && statistics.requestsTotal >= maxRequestsPerCrawl;
  const crawlComplete =
    !stoppedAtRequestLimit &&
    await queue.isFinished() &&
    (!sitemapRequestList ||
      (sitemapRequestList.isSitemapFullyLoaded() &&
        await sitemapRequestList.isFinished()));
  if (crawlComplete) {

    await saveCheckpoint(checkpointFile, {
      version: 1,
      status: 'complete',
      engine: 'typescript',
      start_url: startUrl,
      language,
    });
  }
}

console.log(
  `done processed=${counters.processed} saved=${counters.saved} unchanged=${counters.unchanged} removed=${counters.removed} output=${outputDir} state=${stateDir}`,
);
