import { Component } from 'react';

/** Shows the error instead of a blank screen if a screen crashes. */
export default class ErrorBoundary extends Component {
  constructor(props) {
    super(props);
    this.state = { error: null };
  }

  static getDerivedStateFromError(error) {
    return { error };
  }

  componentDidCatch(error, info) {
    console.error(error, info);
  }

  render() {
    const { error } = this.state;
    if (!error) return this.props.children;
    return (
      <div className="screen" style={{ paddingTop: 24 }}>
        <h2>Something went wrong</h2>
        <pre className="notice error" style={{ whiteSpace: 'pre-wrap' }}>{String(error.stack || error.message || error)}</pre>
        <button className="pill" onClick={() => { window.location.hash = '#/'; window.location.reload(); }}>Back to library</button>
      </div>
    );
  }
}
