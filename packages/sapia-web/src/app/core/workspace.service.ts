import { Injectable, computed, effect, inject, signal, untracked } from '@angular/core';
import { ConversionError, DEFAULT_PROJECT_ID, LineIndex, UNKNOWN_DIAGRAM_TYPE } from '@sapia/core';
import type {
  AiDiagnostic,
  AiProjectSummary,
  AiWorkspace,
  Detection,
  Diagnostic,
  DiagramSnapshot,
  LanguageCapability,
  LanguageSupport,
  RenderTheme,
  StoredDiagramMeta,
  TextRange,
} from '@sapia/core';
import { I18nService } from './i18n.service';
import { ProjectService } from './project.service';
import { SapiaService } from './sapia.service';
import { ThemeService } from './theme.service';

const SESSION_KEY = 'sapia.session';

export type PreviewState = 'empty' | 'unknown' | 'unsupported' | 'rendering' | 'ok' | 'error';

interface CheckResult {
  diagnostics: Diagnostic[];
  svg?: string;
  /** Unexpected failure of the engine itself (not a syntax error). */
  failure?: string;
  ms: number;
}

let renderCounter = 0;

/**
 * State of the diagram being edited: source, detection, diagnostics, the
 * rendered picture and persistence. Everything is exposed as signals.
 */
@Injectable({ providedIn: 'root' })
export class WorkspaceService {
  private readonly sapia = inject(SapiaService);
  private readonly i18n = inject(I18nService);
  private readonly theme = inject(ThemeService);
  private readonly projects = inject(ProjectService);

  // -- document ------------------------------------------------------------
  /** False while no diagram is open: the app shows its start page instead of the editor. */
  readonly isOpen = signal(false);
  readonly id = signal<string | null>(null);
  /** Project of the open diagram; for an unsaved diagram the one it will be saved to. */
  readonly projectId = signal<string>(DEFAULT_PROJECT_ID);
  readonly project = computed(() => this.projects.byId(this.projectId()) ?? null);
  readonly name = signal('');
  readonly source = signal('');
  private readonly savedSource = signal<string | null>(null);
  private readonly savedName = signal<string | null>(null);
  readonly dirty = computed(() => this.source() !== (this.savedSource() ?? '') || (this.id() !== null && this.name() !== this.savedName()));
  readonly isSaved = computed(() => this.id() !== null && !this.dirty());

  // -- analysis ------------------------------------------------------------
  readonly detection = computed<Detection | null>(() => {
    this.sapia.registryVersion();
    return this.sapia.core.languages.detect(this.source());
  });
  readonly language = computed<LanguageSupport | undefined>(() => this.sapia.core.languages.get(this.detection()?.languageId));
  readonly diagramType = computed(() => this.detection()?.diagramType ?? UNKNOWN_DIAGRAM_TYPE);
  readonly conversionTargets = computed(() => {
    this.sapia.registryVersion();
    const detection = this.detection();
    if (!detection) return [];
    return this.sapia.core.conversion
      .targetsFor(detection.languageId, detection.diagramType)
      .map((id) => this.sapia.core.languages.get(id))
      .filter((l): l is LanguageSupport => !!l);
  });

  readonly diagnostics = signal<Diagnostic[]>([]);
  readonly errorCount = computed(() => this.diagnostics().filter((d) => d.severity === 'error').length);
  readonly warningCount = computed(() => this.diagnostics().filter((d) => d.severity === 'warning').length);

  // -- preview -------------------------------------------------------------
  readonly svg = signal<string | null>(null);
  /** The theme the current picture was rendered in. */
  readonly svgTheme = signal<RenderTheme>('light');
  readonly previewState = signal<PreviewState>('empty');
  readonly renderMs = signal<number | null>(null);
  readonly renderFailure = signal<string | null>(null);
  /** True when the picture belongs to an older, still valid version of the source. */
  readonly previewStale = computed(() => this.previewState() === 'error' && this.svg() !== null);

  // -- library -------------------------------------------------------------
  /** Saved diagrams of the active project. */
  readonly library = computed<StoredDiagramMeta[]>(() => this.projects.diagrams()[this.projects.activeId()] ?? []);

  /** Request for the editor to select and reveal a range. */
  readonly reveal = signal<{ range: TextRange; nonce: number } | null>(null);
  /** Position of the primary cursor (zero-based), maintained by the editor. */
  readonly cursor = signal({ line: 0, column: 0 });

  private timer: ReturnType<typeof setTimeout> | undefined;
  private runId = 0;
  private readonly started = signal(false);

  constructor() {
    // Re-validate and re-render after edits, debounced.
    effect(() => {
      // The core only exists once the app initializer ran.
      if (!this.started()) return;
      const source = this.source();
      const detection = this.detection();
      const theme = this.theme.diagramTheme();
      this.i18n.locale();
      untracked(() => this.schedule(source, detection, theme));
    });
    // Keep the working copy across reloads.
    effect(() => {
      if (!this.started()) return;
      if (!this.isOpen()) {
        try {
          localStorage.removeItem(SESSION_KEY);
        } catch {
          /* ignore */
        }
        return;
      }
      const session = { id: this.id(), projectId: this.projectId(), name: this.name(), source: this.source(), savedSource: this.savedSource(), savedName: this.savedName() };
      try {
        localStorage.setItem(SESSION_KEY, JSON.stringify(session));
      } catch {
        /* ignore */
      }
    });
  }

  /** Restores the last session; without one the start page is shown. */
  async start(): Promise<void> {
    await this.projects.start();
    try {
      const raw = localStorage.getItem(SESSION_KEY);
      if (raw) {
        const session = JSON.parse(raw) as { id: string | null; projectId?: string; name: string; source: string; savedSource: string | null; savedName: string | null };
        if (typeof session.source === 'string' && session.source.trim()) {
          const projectId = session.projectId && this.projects.byId(session.projectId) ? session.projectId : DEFAULT_PROJECT_ID;
          const stillExists = session.id ? (this.projects.diagrams()[projectId] ?? []).some((d) => d.id === session.id) : true;
          this.projectId.set(projectId);
          this.id.set(stillExists ? session.id : null);
          this.name.set(session.name || this.i18n.t('doc.untitled'));
          this.source.set(session.source);
          this.savedSource.set(stillExists ? session.savedSource : null);
          this.savedName.set(stillExists ? session.savedName : null);
          this.isOpen.set(true);
        }
      }
    } catch {
      /* corrupt session – start fresh */
    }
    this.started.set(true);
    this.schedule(this.source(), this.detection(), this.theme.diagramTheme(), 0);
  }

  // -- editing -------------------------------------------------------------
  setSource(source: string): void {
    this.source.set(source);
  }

  rename(name: string): void {
    this.name.set(name.trim() || this.i18n.t('doc.untitled'));
  }

  revealRange(range: TextRange): void {
    this.reveal.set({ range, nonce: Date.now() + Math.random() });
  }

  /** Jumps to the source of a clicked diagram element. Returns false when it cannot be located. */
  locate(path: Parameters<NonNullable<LanguageSupport['locate']>>[0]['path'], reveal = true): TextRange | null {
    const language = this.language();
    if (!language?.locate) return null;
    let range: TextRange | null = null;
    try {
      range = language.locate({ source: this.source(), diagramType: this.diagramType(), path });
    } catch {
      range = null;
    }
    if (range && reveal) this.revealRange(range);
    return range;
  }

  // -- documents -----------------------------------------------------------
  newBlank(projectId = this.projects.activeId()): void {
    this.open(null, this.i18n.t('doc.untitled'), '', null, projectId);
  }

  /** Opens a diagram received through a share link as a new, unsaved document. */
  openShared(name: string, source: string): void {
    this.open(null, name, source, null);
    // Unlike a template it is not in the library yet: treat it as unsaved work.
    this.savedSource.set(null);
  }

  newFromTemplate(languageId: string, diagramType: string, projectId = this.projects.activeId()): boolean {
    const language = this.sapia.core.languages.get(languageId);
    const template = language?.diagramTypes.find((t) => t.id === diagramType)?.template;
    if (!language || !template) return false;
    this.open(null, this.i18n.diagramType(diagramType), template, null, projectId);
    return true;
  }

  /** Closes the open diagram without saving and returns to the start page. */
  close(): void {
    this.isOpen.set(false);
    this.id.set(null);
    this.name.set('');
    this.source.set('');
    this.savedSource.set(null);
    this.savedName.set(null);
    this.cursor.set({ line: 0, column: 0 });
  }

  private open(id: string | null, name: string, source: string, saved: { source: string; name: string } | null, projectId = this.projects.activeId()): void {
    this.isOpen.set(true);
    this.id.set(id);
    this.projectId.set(projectId);
    this.name.set(name);
    this.source.set(source);
    // A fresh template or blank document is pristine until the user edits it.
    this.savedSource.set(saved?.source ?? source);
    this.savedName.set(saved?.name ?? null);
    this.cursor.set({ line: 0, column: 0 });
  }

  async openDiagram(id: string, projectId = this.projects.activeId()): Promise<boolean> {
    const diagram = await this.sapia.projects.getDiagram(projectId, id);
    if (!diagram) return false;
    this.open(diagram.id, diagram.name, diagram.source, { source: diagram.source, name: diagram.name }, projectId);
    return true;
  }

  /** Saves the open diagram into its project. Only the user triggers this, never the assistant. */
  async save(): Promise<void> {
    const detection = this.detection();
    const projectId = this.projectId();
    const { diagram: saved, status } = await this.sapia.projects.saveDiagram(projectId, {
      id: this.id() ?? undefined,
      name: this.name() || this.i18n.t('doc.untitled'),
      source: this.source(),
      languageId: detection?.languageId,
      diagramType: detection?.diagramType,
    });
    this.id.set(saved.id);
    this.name.set(saved.name);
    this.savedSource.set(saved.source);
    this.savedName.set(saved.name);
    this.projects.setStatus(projectId, status);
    await this.projects.refreshProject(projectId);
  }

  /**
   * Moves the open diagram to another project. A saved diagram is moved right
   * away; an unsaved one will simply be saved there.
   */
  async moveTo(projectId: string): Promise<void> {
    const id = this.id();
    if (projectId === this.projectId()) return;
    if (!id) return void this.projectId.set(projectId);
    // Unsaved edits stay in the editor: the move takes the stored version.
    await this.moveDiagram(id, this.projectId(), projectId);
  }

  /** Moves a saved diagram between projects and follows it in the editor when it is open. */
  async moveDiagram(id: string, from: string, to: string): Promise<StoredDiagramMeta | null> {
    if (from === to) return null;
    const { diagram, status } = await this.sapia.projects.moveDiagram(id, from, to);
    if (this.id() === id && this.projectId() === from) {
      this.id.set(diagram.id);
      this.projectId.set(to);
      this.savedName.set(diagram.name);
    }
    this.projects.setStatus(to, status);
    await Promise.all([this.projects.refreshProject(from), this.projects.refreshProject(to)]);
    return diagram;
  }

  /** Reloads the open diagram after its project was synchronised, unless it has unsaved edits. */
  async reloadFromProject(projectId: string): Promise<void> {
    const id = this.id();
    if (!id || this.projectId() !== projectId || this.dirty()) return;
    const diagram = await this.sapia.projects.getDiagram(projectId, id);
    if (!diagram) {
      // Removed remotely: keep it open as unsaved work.
      this.id.set(null);
      this.savedSource.set(null);
      this.savedName.set(null);
      return;
    }
    if (diagram.source === this.source() && diagram.name === this.name()) return;
    this.open(diagram.id, diagram.name, diagram.source, { source: diagram.source, name: diagram.name }, projectId);
  }

  async duplicate(): Promise<void> {
    this.id.set(null);
    this.name.set(`${this.name()} ${this.i18n.t('doc.copySuffix')}`);
    this.savedSource.set(null);
    this.savedName.set(null);
    await this.save();
  }

  async deleteDiagram(id: string, projectId: string): Promise<void> {
    const status = await this.sapia.projects.deleteDiagram(projectId, id);
    this.projects.setStatus(projectId, status);
    // Deleting the open diagram closes it: back to the start page.
    if (this.id() === id && this.projectId() === projectId) this.close();
    await this.projects.refreshProject(projectId);
  }

  async refreshLibrary(): Promise<void> {
    await this.projects.refreshProject(this.projects.activeId());
  }

  // -- conversion ----------------------------------------------------------
  /** Converts the open diagram via its metamodel. Throws {@link ConversionError}. */
  convert(targetLanguageId: string): { warnings: string[] } {
    const detection = this.detection();
    if (!detection) throw new ConversionError('Nothing to convert', 'no-mapper');
    const result = this.sapia.core.conversion.convert({
      source: this.source(),
      from: detection.languageId,
      to: targetLanguageId,
      diagramType: detection.diagramType,
    });
    this.source.set(result.source);
    return { warnings: result.warnings };
  }

  // -- validation and rendering ---------------------------------------------
  private schedule(source: string, detection: Detection | null, theme: RenderTheme, delay = this.sapia.config().editor.renderDelay): void {
    clearTimeout(this.timer);
    const id = ++this.runId;
    if (!source.trim()) {
      this.diagnostics.set([]);
      this.svg.set(null);
      this.previewState.set('empty');
      return;
    }
    const language = this.sapia.core.languages.get(detection?.languageId);
    if (!detection || !language) {
      this.diagnostics.set([]);
      this.svg.set(null);
      this.previewState.set('unknown');
      return;
    }
    this.timer = setTimeout(async () => {
      if (this.previewState() !== 'ok' && this.previewState() !== 'error') this.previewState.set('rendering');
      const result = await this.check(source, detection, theme);
      if (id !== this.runId) return;
      this.diagnostics.set(result.diagnostics);
      this.renderMs.set(result.ms);
      this.renderFailure.set(result.failure ?? null);
      if (result.svg) {
        this.svgTheme.set(theme);
        this.svg.set(result.svg);
        this.previewState.set('ok');
      } else if (!language.render) {
        this.svg.set(null);
        this.previewState.set('unsupported');
      } else {
        this.previewState.set('error');
      }
    }, delay);
  }

  /** Validates and renders a source without touching the editor state. */
  private async check(source: string, detection: Detection, theme: RenderTheme): Promise<CheckResult> {
    const language = this.sapia.core.languages.get(detection.languageId)!;
    const started = performance.now();
    const diagnostics: Diagnostic[] = [];
    let svg: string | undefined;
    let failure: string | undefined;
    try {
      if (language.validate) diagnostics.push(...(await language.validate({ source, diagramType: detection.diagramType })));
    } catch (e) {
      console.warn('[sapia] validation failed', e);
    }
    if (language.render) {
      try {
        const result = await language.render({ source, diagramType: detection.diagramType, theme, renderId: `sapia-render-${++renderCounter}` });
        diagnostics.push(...(result.diagnostics ?? []));
        svg = result.svg;
      } catch (e) {
        failure = e instanceof Error ? e.message : String(e);
      }
    }
    const seen = new Set<string>();
    const unique = diagnostics
      .filter((d) => {
        const key = `${d.from}:${d.to}:${d.message}`;
        const lineKey = `${new LineIndex(source).positionAt(d.from).line}:${d.severity}:${d.source}`;
        // Engines report the same problem once when validating and once when rendering.
        if (seen.has(key) || (d.source === 'mermaid' && seen.has(lineKey))) return false;
        seen.add(key);
        seen.add(lineKey);
        return true;
      })
      .sort((a, b) => a.from - b.from);
    return { diagnostics: unique, svg, failure, ms: Math.round(performance.now() - started) };
  }

  // -- AI workspace ----------------------------------------------------------
  private toAiDiagnostics(source: string, diagnostics: Diagnostic[]): AiDiagnostic[] {
    const index = new LineIndex(source);
    return diagnostics.map((d) => ({ line: index.positionAt(d.from).line + 1, severity: d.severity, message: d.message }));
  }

  private async snapshot(): Promise<DiagramSnapshot> {
    const source = this.source();
    const detection = this.detection();
    let diagnostics: AiDiagnostic[] = [];
    if (detection && source.trim()) {
      const result = await this.check(source, detection, this.theme.diagramTheme());
      diagnostics = this.toAiDiagnostics(source, result.diagnostics);
      if (result.failure) diagnostics.push({ line: 1, severity: 'error', message: result.failure });
    }
    const project = this.project();
    return {
      id: this.id(),
      name: this.name(),
      project: { id: this.projectId(), name: this.projects.name(project) },
      saved: this.isSaved(),
      source,
      languageId: detection?.languageId ?? null,
      diagramType: detection?.diagramType ?? null,
      diagnostics,
      conversionTargets: this.conversionTargets().map((l) => l.id),
    };
  }

  /** The operations the AI assistant's tools are allowed to perform. */
  readonly aiWorkspace: AiWorkspace = {
    getActiveDiagram: () => this.snapshot(),
    setActiveSource: async (source) => {
      if (!this.isOpen()) this.open(null, this.i18n.t('doc.untitled'), '', null);
      this.source.set(source);
      return this.snapshot();
    },
    listProjects: async () => this.aiProjects(),
    setActiveProject: async (projectId) => {
      if (!this.projects.byId(projectId)) return false;
      this.projects.setActive(projectId);
      return true;
    },
    listDiagrams: async (projectId) => {
      const id = this.aiProjectId(projectId);
      await this.projects.refreshProject(id);
      return this.projects.diagrams()[id] ?? [];
    },
    readDiagram: async (id, projectId) => {
      const d = await this.sapia.projects.getDiagram(this.aiProjectId(projectId), id);
      return d ? { name: d.name, source: d.source } : null;
    },
    createDiagram: async ({ name, source, projectId }) => {
      // The assistant never saves: the new diagram stays unsaved until the user saves it.
      this.open(null, name.trim() || this.i18n.t('doc.untitled'), source, null, this.aiProjectId(projectId));
      this.savedSource.set(null);
      return this.snapshot();
    },
    openDiagram: async (id, projectId) => ((await this.openDiagram(id, this.aiProjectId(projectId))) ? this.snapshot() : null),
    renameActiveDiagram: async (name) => this.rename(name),
    setActiveDiagramProject: async (projectId) => {
      const target = this.aiProjectId(projectId);
      if (this.id()) throw new Error('The open diagram is already saved. Moving saved diagrams is up to the user (project menu next to the title).');
      this.projectId.set(target);
      return this.snapshot();
    },
    convertActiveDiagram: async (target) => {
      const { warnings } = this.convert(target);
      return { snapshot: await this.snapshot(), warnings };
    },
    checkSource: async (source) => {
      const detection = this.sapia.core.languages.detect(source);
      if (!detection) return { languageId: null, diagramType: null, diagnostics: [] };
      const result = await this.check(source, detection, this.theme.diagramTheme());
      const diagnostics = this.toAiDiagnostics(source, result.diagnostics);
      if (result.failure) diagnostics.push({ line: 1, severity: 'error', message: result.failure });
      return { languageId: detection.languageId, diagramType: detection.diagramType, diagnostics };
    },
    listCapabilities: async () => this.capabilities(),
    getTemplate: async (languageId, diagramType) =>
      this.sapia.core.languages.get(languageId)?.diagramTypes.find((t) => t.id === diagramType)?.template ?? null,
  };

  private aiProjectId(projectId: string | undefined): string {
    if (!projectId) return this.projects.activeId();
    if (!this.projects.byId(projectId)) throw new Error(`No project with id ${projectId}. Call list_projects for the ids.`);
    return projectId;
  }

  /** Projects as the assistant sees them. */
  aiProjects(): AiProjectSummary[] {
    return this.projects.projects().map((p) => ({
      id: p.id,
      name: this.projects.name(p),
      ...(p.description ? { description: p.description } : {}),
      storage: p.location.type,
      ...(p.location.type !== 'local-storage' ? { location: this.projects.locationLabel(p.location) } : {}),
      isDefault: p.isDefault,
      active: p.id === this.projects.activeId(),
      diagramCount: this.projects.diagrams()[p.id]?.length ?? 0,
      syncState: p.status.state,
    }));
  }

  capabilities(): LanguageCapability[] {
    const { languages, conversion } = this.sapia.core;
    return languages.all().map((l) => ({
      id: l.id,
      name: l.name,
      diagramTypes: l.diagramTypes.map((t) => t.id),
      convertibleTypes: l.diagramTypes.map((t) => t.id).filter((t) => conversion.targetsFor(l.id, t).length > 0),
    }));
  }
}
