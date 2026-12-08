// One broken view must not blank the page: a render error in a pane shows here, with a way back.
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  /** Where the error happened, in the message: "the walk", "this replay". */
  what: string;
  /**
   * Clears whatever state the pane was rendering. It must also make the parent render fresh children (e.g. bump a
   * key on this boundary): the boundary itself only holds the children it was last given.
   */
  onReset?: () => void;
  /** Told when the pane breaks, so the parent can rebuild it later (e.g. on the next search). */
  onError?: (error: Error) => void;
  children?: ReactNode;
}

export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`workbench: ${this.props.what} failed to render`, error, info.componentStack);
    this.props.onError?.(error);
  }

  private reset = () => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  render() {
    const e = this.state.error;
    if (!e) return this.props.children ?? null;
    return (
      <div className="pane-error" role="alert" data-testid="pane-error">
        <p className="boot-title">Something in {this.props.what} could not be shown.</p>
        <p className="error">{e.message}</p>
        <button type="button" className="btn" onClick={this.reset}>
          Reset this view
        </button>
      </div>
    );
  }
}
