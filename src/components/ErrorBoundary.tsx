import React from 'react';

interface ErrorBoundaryState {
  hasError: boolean;
  message: string;
}

export class ErrorBoundary extends React.Component<
  { children: React.ReactNode },
  ErrorBoundaryState
> {
  constructor(props: { children: React.ReactNode }) {
    super(props);
    this.state = { hasError: false, message: '' };
  }

  static getDerivedStateFromError(error: Error): ErrorBoundaryState {
    return {
      hasError: true,
      message: error?.message || 'An unexpected error occurred.',
    };
  }

  render() {
    if (this.state.hasError) {
      return (
        <div className="min-h-screen bg-light-background text-light-on-background flex items-center justify-center p-gutter-lg">
          <div className="max-w-lg w-full bg-light-surface-container-lowest border border-light-outline-variant rounded p-gutter-lg flex flex-col gap-gutter-md">
            <h1 className="font-headline text-headline-md text-light-error">
              Unable to complete operation
            </h1>
            <p className="font-body text-body-md text-light-on-surface-variant break-words">
              {this.state.message}
            </p>
            <div>
              <button
                type="button"
                onClick={() => window.location.reload()}
                className="px-4 py-2 rounded-sm bg-light-primary text-light-on-primary font-label text-label-lg cursor-pointer"
              >
                Reload application
              </button>
            </div>
          </div>
        </div>
      );
    }
    return this.props.children;
  }
}
