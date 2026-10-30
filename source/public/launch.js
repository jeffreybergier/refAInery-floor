// UI placeholder only. Request dispatch remains exclusively in the CLI.
const form = document.querySelector('#request-form');
const prompt = document.querySelector('#request');
const status = document.querySelector('#submit-status');
form.addEventListener('submit', event => {
  event.preventDefault();
  if (!prompt.value.trim()) {
    prompt.setCustomValidity('Enter a request.');
    prompt.reportValidity();
    return;
  }
  status.textContent = 'Not submitted: web submission is not connected yet. Requests still run through the CLI.';
  status.hidden = false;
});
prompt.addEventListener('input', () => {
  prompt.setCustomValidity('');
  status.hidden = true;
});
document.querySelector('#submit-request').disabled = false;
