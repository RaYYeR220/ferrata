// One broken view must not blank the page: a render error in a pane shows here, with a way back.
import { Component, type ErrorInfo, type ReactNode } from 'react';

interface Props {
  /** Where the error happened, in the message: "the walk", "this replay". */
  what: string;
  /** Clears whatever state the pane was rendering, before it renders again. */
  onReset?: () => void;
  children: ReactNode;
}

export class ErrorBoundary extends Component<Props, { error: Error | null }> {
  state: { error: Error | null } = { error: null };

  static getDerivedStateFromError(error: Error) {
    return { error };
  }

  componentDidCatch(error: Error, info: ErrorInfo) {
    console.error(`workbench: ${this.props.what} failed to render`, error, info.componentStack);
  }

  private reset = () => {
    this.props.onReset?.();
    this.setState({ error: null });
  };

  render() {
    const e = this.state.error;
    if (!e) return this.props.children;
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
