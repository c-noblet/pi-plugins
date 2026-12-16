/**
 * pi glue for the review screen: owns a `State`, maps keys to reducer actions, renders through
 * `renderScreen`, hosts pi-tui's `Editor` for comment / note editing. No decision logic lives here.
 */
import type { Theme } from "@earendil-works/pi-coding-agent";

import {
  type Component,
  Editor,
  type EditorTheme,
  type Focusable,
  matchesKey,
  type TUI,
  type TuiMouseEvent,
  type TuiMouseEventResult,
} from "@earendil-works/pi-tui";

import type { Finding, Review } from "./schema.ts";

import { editExternally } from "./external-editor.ts";
import { fileLinkUrl, resolveInside } from "./file-context.ts";
import { routeKey } from "./keys.ts";
import { chooseLayout } from "./layout.ts";
import { type Palette, themePalette } from "./palette.ts";
import { type Box, renderScreen } from "./render-screen.ts";
import {
  type Action,
  currentFinding,
  type EditTarget,
  editInitialText,
  initState,
  reduce,
  type State,
} from "./state.ts";

const MIN_HEIGHT = 14;
const MAX_HEIGHT = 48;
/** The screen is a full-terminal overlay: keep one row free so the last line never scrolls the terminal. */
const RESERVED_ROWS = 1;
const EDITOR_PADDING = 1;

const EDIT_TITLES: Record<EditTarget, string> = {
  comment: "comment",
  correction: "wanted correction (what the agent should change)",
  investigation: "investigation brief (what to find out and where to look in the codebase)",
  note: "note (for the agent, not posted)",
};

/** Rows per wheel notch. */
const WHEEL_ROWS = 3;

const emptyBox: Box = { x: 0, y: 0, width: 0, height: 0 };
const inside = (box: Box, x: number, y: number) =>
  box.height > 0 && x >= box.x && x < box.x + box.width && y >= box.y && y < box.y + box.height;

export class ReviewComponent implements Component, Focusable {
  private state: State;
  private palette: Palette;
  private editor: Editor | undefined;
  private externalEditing = false;
  private lastMaxScroll = 0;
  private lastPageSize = 8;
  private scrollBox: Box = emptyBox;
  private isFocused = false;
  private finished = false;
  private readonly closers: Array<() => void> = [];

  private readonly tui: TUI;
  private readonly theme: Theme;
  /** Directory the finding paths are relative to; nothing outside it is linked. */
  private readonly cwd: string;
  private readonly onFinish: (state: State) => void;

  constructor(tui: TUI, theme: Theme, review: Review, cwd: string, onFinish: (state: State) => void) {
    this.tui = tui;
    this.theme = theme;
    this.cwd = cwd;
    this.onFinish = onFinish;
    this.state = initState(review);
    this.palette = themePalette(theme);
  }

  get focused(): boolean {
    return this.isFocused;
  }

  set focused(value: boolean) {
    this.isFocused = value;
    if (this.editor !== undefined) {
      this.editor.focused = value;
    }
  }

  /** Ends the review from outside (e.g. the tool call was aborted). */
  abort(): void {
    this.dispatch({ type: "forceCancel" });
  }

  /** Runs `callback` once the review is over (submitted, cancelled or aborted). */
  onClose(callback: () => void): void {
    this.closers.push(callback);
  }

  invalidate(): void {
    this.palette = themePalette(this.theme);
    this.editor?.invalidate();
  }

  render(width: number): string[] {
    const rows = this.tui.terminal.rows;
    const height = Math.max(MIN_HEIGHT, Math.min(rows - RESERVED_ROWS, MAX_HEIGHT));
    const editorLines = this.editor === undefined ? undefined : this.editorBlock(width);

    const screen = renderScreen({
      state: this.state,
      width,
      height,
      palette: this.palette,
      linkOf: (finding) => this.linkOf(finding),
      ...(editorLines === undefined ? {} : { editorLines }),
    });
    this.lastMaxScroll = screen.maxScroll;
    this.lastPageSize = screen.pageSize;
    this.scrollBox = screen.scrollBox;
    return screen.lines;
  }

  /** Mouse wheel (fullscreen mode only): over the sections area it scrolls them. */
  handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
    if (event.type !== "wheel" || this.externalEditing || this.finished) {
      return undefined;
    }
    const delta = Math.sign(event.wheelDelta ?? 0) * WHEEL_ROWS;
    if (delta === 0) {
      return undefined;
    }
    if (inside(this.scrollBox, event.x, event.y)) {
      this.dispatch({ type: "scroll", delta, max: this.lastMaxScroll });
      return { handled: true };
    }
    return undefined;
  }

  handleInput(data: string): void {
    if (this.externalEditing || this.finished) {
      return;
    }
    if (this.state.mode.kind === "edit") {
      this.handleEditInput(data);
      return;
    }

    const action = routeKey(data, {
      mode: this.state.mode.kind,
      pageSize: this.lastPageSize,
      maxScroll: this.lastMaxScroll,
    });
    if (action !== undefined) {
      this.dispatch(action);
    }
  }

  /** `file://<absolute path>:<line>`: what Zed's terminal opens at the line on a cmd/ctrl-click. */
  private linkOf(finding: Finding): string | undefined {
    const absolute = resolveInside(this.cwd, finding.file);
    return absolute === undefined ? undefined : fileLinkUrl(absolute, finding.startLine);
  }

  private dispatch(action: Action): void {
    this.state = reduce(this.state, action);

    this.syncEditor();

    if (this.state.outcome !== undefined) {
      this.finish();
      return;
    }
    this.tui.requestRender();
  }

  /** Hands the final state to pi exactly once. */
  private finish(): void {
    if (this.finished) {
      return;
    }
    this.finished = true;
    this.editor = undefined;
    for (const close of this.closers) {
      close();
    }
    this.onFinish(this.state);
  }

  /** The editor exists exactly while the state is in edit mode. */
  private syncEditor(): void {
    const { mode } = this.state;
    if (mode.kind !== "edit") {
      this.editor = undefined;
    } else if (this.editor === undefined) {
      this.openEditor(mode.target);
    }
  }

  private openEditor(target: EditTarget): void {
    const editor = new Editor(this.tui, this.editorTheme(), { paddingX: EDITOR_PADDING });
    editor.setText(editInitialText(this.state, target));
    editor.focused = this.isFocused;
    editor.onSubmit = (text) => this.dispatch({ type: "commitEdit", text });
    this.editor = editor;
  }

  private handleEditInput(data: string): void {
    const editor = this.editor;
    if (editor === undefined) {
      return;
    }
    if (matchesKey(data, "escape")) {
      this.dispatch({ type: "cancelEdit" });
      return;
    }
    if (matchesKey(data, "ctrl+g")) {
      void this.editExternally(editor);
      return;
    }
    editor.handleInput(data);
    this.tui.requestRender();
  }

  private async editExternally(editor: Editor): Promise<void> {
    this.externalEditing = true;
    try {
      editor.setText(await editExternally(this.tui, editor.getText()));
    } catch (error) {
      if (!this.finished) {
        this.state = {
          ...this.state,
          notice: `External editor failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    } finally {
      this.externalEditing = false;
      if (!this.finished) {
        this.tui.requestRender(true);
      }
    }
  }

  /** Title + editor, rendered at the detail pane's width. */
  private editorBlock(width: number): string[] {
    const editor = this.editor;
    if (editor === undefined || this.state.mode.kind !== "edit") {
      return [];
    }
    const detailWidth = chooseLayout(width).detailWidth;
    const what = EDIT_TITLES[this.state.mode.target];
    const title = this.palette.bold(this.palette.accent(`Editing ${what} of ${currentFinding(this.state).id}`));
    return [title, ...editor.render(detailWidth)];
  }

  private editorTheme(): EditorTheme {
    const { theme } = this;
    return {
      borderColor: (text) => theme.fg("accent", text),
      selectList: {
        selectedPrefix: (text) => theme.fg("accent", text),
        selectedText: (text) => theme.fg("accent", text),
        description: (text) => theme.fg("muted", text),
        scrollInfo: (text) => theme.fg("dim", text),
        noMatch: (text) => theme.fg("warning", text),
      },
    };
  }
}
