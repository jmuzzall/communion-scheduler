// Asks for confirmation before submitting any form marked data-confirm="message".
// (Kept in a file so the content security policy can block inline scripts.)
document.addEventListener('submit', function (e) {
  var form = e.target;
  var msg = form && form.getAttribute && form.getAttribute('data-confirm');
  if (msg && !window.confirm(msg)) e.preventDefault();
}, true);
