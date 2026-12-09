export async function inject(src: string, attributes: Record<string, string> = {}): Promise<void> {
  return new Promise((resolve) => {
    const script = document.createElement('script');
    script.src = src;
    for (const [name, value] of Object.entries(attributes)) script.setAttribute(name, value);

    script.addEventListener('load', () => {
      script.remove();
      resolve();
    });

    document.head.prepend(script);
  });
}
