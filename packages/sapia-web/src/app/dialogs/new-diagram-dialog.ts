import { ChangeDetectionStrategy, Component, computed, inject, signal } from '@angular/core';
import { MatDialogRef } from '@angular/material/dialog';
import { MatMenuModule } from '@angular/material/menu';
import { MatTooltipModule } from '@angular/material/tooltip';
import { DomSanitizer } from '@angular/platform-browser';
import type { SafeHtml } from '@angular/platform-browser';
import { I18nService } from '../core/i18n.service';
import { ProjectService } from '../core/project.service';
import { SapiaService } from '../core/sapia.service';
import { Icon } from '../ui/icon';
import { LanguageBadge } from '../ui/language-badge';
import { ProjectIcon } from '../ui/project-icon';
import { glyphMarkup } from './diagram-glyphs';

export type NewDiagramResult =
  | { kind: 'template'; languageId: string; diagramType: string; projectId: string }
  | { kind: 'blank'; projectId: string };

/** Template gallery: every language's diagram types that ship a starter. */
@Component({
  selector: 'sapia-new-diagram-dialog',
  imports: [Icon, LanguageBadge, MatMenuModule, MatTooltipModule, ProjectIcon],
  template: `
    <header>
      <div>
        <h2>{{ t('new.title') }}</h2>
        <p>{{ t('new.subtitle') }}</p>
      </div>
      <button class="icon-button" (click)="ref.close()" [attr.aria-label]="t('action.close')"><sapia-icon name="close" /></button>
    </header>

    <div class="controls">
      <div class="tabs" role="tablist">
        @for (language of languages(); track language.id) {
          <button role="tab" class="tab" [class.active]="language.id === selected()" [attr.aria-selected]="language.id === selected()" (click)="selected.set(language.id)">
            <sapia-language-badge [languageId]="language.id" [name]="language.name" [size]="22" />
            {{ language.name }}
          </button>
        }
      </div>

      @if (selectedProject(); as project) {
        <button
          type="button"
          class="project-picker"
          [matMenuTriggerFor]="projectMenu"
          [attr.aria-label]="t('new.project') + ': ' + projects.name(project)"
          [matTooltip]="t('new.projectHint')"
        >
          <sapia-project-icon [type]="project.location.type" [isDefault]="project.isDefault" [size]="24" />
          <span class="project-text">
            <small>{{ t('new.project') }}</small>
            <strong>{{ projects.name(project) }}</strong>
          </span>
          <sapia-icon class="chevron" name="chevron-down" [size]="14" />
        </button>
      }
    </div>

    <mat-menu #projectMenu="matMenu" class="project-menu" xPosition="before">
      <div class="menu-caption">{{ t('new.projectCaption') }}</div>
      @for (project of projects.projects(); track project.id) {
        <button mat-menu-item class="menu-rich" (click)="projectId.set(project.id)">
          <sapia-project-icon [type]="project.location.type" [isDefault]="project.isDefault" [size]="26" />
          <span class="menu-label">
            {{ projects.name(project) }}
            <small>{{ projects.locationLabel(project.location) }}</small>
          </span>
          @if (project.id === projectId()) {
            <sapia-icon class="menu-trailing" name="check" [size]="14" />
          }
        </button>
      }
    </mat-menu>

    <div class="grid">
      @for (type of templates(); track type.id) {
        <button class="card" (click)="chooseTemplate(type.id)">
          <span class="glyph" [innerHTML]="glyph(type.id)"></span>
          <span class="label">{{ i18n.diagramType(type.id) }}</span>
        </button>
      }
      <button class="card blank" (click)="chooseBlank()">
        <span class="glyph"><sapia-icon name="plus" [size]="26" [stroke]="1.4" /></span>
        <span class="label">{{ t('new.blank') }}</span>
      </button>
    </div>
  `,
  styleUrl: './new-diagram-dialog.scss',
  changeDetection: ChangeDetectionStrategy.OnPush,
})
export class NewDiagramDialog {
  protected readonly ref = inject<MatDialogRef<NewDiagramDialog, NewDiagramResult>>(MatDialogRef);
  protected readonly i18n = inject(I18nService);
  protected readonly projects = inject(ProjectService);
  private readonly sapia = inject(SapiaService);
  protected readonly t = this.i18n.t;

  protected readonly languages = computed(() => {
    this.sapia.registryVersion();
    return this.sapia.core.languages.all().filter((l) => l.diagramTypes.some((t) => t.template));
  });
  protected readonly selected = signal(this.languages()[0]?.id ?? '');
  protected readonly templates = computed(() => this.sapia.core.languages.get(this.selected())?.diagramTypes.filter((t) => t.template) ?? []);
  protected readonly projectId = signal(this.projects.activeId());
  protected readonly selectedProject = computed(() => this.projects.byId(this.projectId()) ?? this.projects.active());

  private readonly sanitizer = inject(DomSanitizer);
  private readonly glyphs = new Map<string, SafeHtml>();

  protected chooseTemplate(diagramType: string): void {
    this.ref.close({ kind: 'template', languageId: this.selected(), diagramType, projectId: this.projectId() });
  }

  protected chooseBlank(): void {
    this.ref.close({ kind: 'blank', projectId: this.projectId() });
  }

  protected glyph(type: string): SafeHtml {
    let value = this.glyphs.get(type);
    if (!value) {
      // Bundled artwork only, never user content.
      value = this.sanitizer.bypassSecurityTrustHtml(glyphMarkup(type));
      this.glyphs.set(type, value);
    }
    return value;
  }
}
