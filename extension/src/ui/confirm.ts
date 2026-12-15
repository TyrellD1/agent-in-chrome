const id = new URLSearchParams(location.search).get('id') ?? '';

async function load(): Promise<void> {
  const { question } = await chrome.runtime.sendMessage({ type: 'aic-confirm-get', id });
  const title = document.getElementById('title')!;
  const detail = document.getElementById('detail')!;
  const buttons = document.getElementById('buttons')!;
  if (!question) {
    title.textContent = 'This question was already answered.';
    setTimeout(() => window.close(), 1500);
    return;
  }
  document.title = question.title;
  title.textContent = question.title;
  detail.textContent = question.detail;
  question.buttons.forEach(([value, label]: [string, string], i: number) => {
    const b = document.createElement('button');
    b.textContent = label;
    if (i === 0)
      b.className = 'primary';
    if (value === 'deny')
      b.className = 'danger';
    b.addEventListener('click', async () => {
      await chrome.runtime.sendMessage({ type: 'aic-confirm-answer', id, answer: value });
      window.close();
    });
    buttons.append(b);
  });
}

void load();
