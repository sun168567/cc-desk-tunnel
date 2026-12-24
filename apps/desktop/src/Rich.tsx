import { lazy, PureComponent, Suspense } from 'react';

const RichText = lazy(() => import('./RichText.tsx'));
// An earlier page can bring a reply that Markdown or one of its renderers cannot
// display. Keep that message readable without unmounting the conversation and draft.
export class Rich extends PureComponent<{ text: string; loadingClass?: string }> {
  state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  render() {
    const { text } = this.props;
    if (this.state.failed) return <p className="plain-reply">{text}</p>;
    return (
      <Suspense fallback={<p className={this.props.loadingClass}>{text}</p>}>
        <RichText text={text} />
      </Suspense>
    );
  }
}
