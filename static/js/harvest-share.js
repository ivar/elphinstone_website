// Harvest Share pages: keeps the landing page, the home page feature and the thank-you page in
// step with the live numbers from /api/harvest-share/status.
//
// The pages work without this script: Hugo renders the state that applied when the site was
// built, the forms are ordinary forms, and the server enforces every limit. The script only
// corrects what is shown (places left, sold out, which form) and adds the payment summary.
(function () {
  var API = "/api/harvest-share";

  var ERRORS = {
    details: "Please check your name, email and phone number, and choose a share.",
    terms: "Please accept the membership terms to continue.",
    "sold-out": "Sorry, that share sold out a moment ago. You can join its waitlist below.",
    "already-registered": "There is already a share reserved with that email address. Check your inbox for our email, or write to us if something looks wrong.",
    "not-open": "Registration isn't open yet. You can join the priority list below.",
    "not-sold-out": "Good news: that share still has places, so you can register now instead of joining the waitlist.",
    "payments-unavailable": "Online payment isn't available right now. Please email us to reserve a share.",
    "payment-error": "We couldn't reach the payment page, and nothing was charged. Please try again in a minute.",
    cancelled: "The payment was cancelled and nothing was charged. Your details are still needed below if you'd like to try again.",
    closed: "This season has finished.",
    unavailable: "Something went wrong on our side and your details were not saved. Please try again, or email us.",
  };

  var money = function (amount) {
    return "$" + Number(amount).toLocaleString("en-CA", { maximumFractionDigits: 2 });
  };
  var all = function (selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  };

  // Which blocks are visible, from the live status. Matches partials/harvest-share/state.html.
  function tokensFor(status) {
    var tokens = [status.state];
    if (status.state !== "open") return tokens;
    var keys = Object.keys(status.shares);
    var anySoldOut = false;
    keys.forEach(function (key) {
      var left = status.shares[key].remaining > 0;
      tokens.push(key + (left ? "-available" : "-soldout"));
      if (!left) anySoldOut = true;
    });
    if (status.remaining > 0) tokens.push(status.registration ? "register" : "register-off");
    else tokens.push("soldout");
    if (anySoldOut) tokens.push("waitlist");
    return tokens;
  }

  function apply(status) {
    var tokens = tokensFor(status);
    all("[data-hs-show]").forEach(function (el) {
      var wanted = el.getAttribute("data-hs-show").split(" ");
      el.hidden = !wanted.some(function (token) {
        return tokens.indexOf(token) !== -1;
      });
    });

    all("[data-hs-remaining]").forEach(function (el) {
      var share = status.shares[el.getAttribute("data-hs-remaining")];
      if (!share) return;
      if (status.state !== "open") el.textContent = share.limit + " memberships available";
      else if (share.remaining <= 0) el.textContent = "Sold out";
      else el.textContent = share.remaining + " of " + share.limit + " memberships available";
    });
    all("[data-hs-left]").forEach(function (el) {
      el.textContent = status.remaining > 0 ? ", with " + status.remaining + (status.remaining === 1 ? " share" : " shares") + " left" : "";
    });

    var form = document.querySelector('[data-hs-form="register"]');
    if (form) {
      all('input[name="share"]', form).forEach(function (input) {
        var gone = status.shares[input.value] && status.shares[input.value].remaining <= 0;
        input.disabled = gone;
        if (gone) input.checked = false;
      });
      all("[data-hs-instalment]", form).forEach(function (el) {
        el.hidden = !status.instalments;
      });
      if (!status.instalments) form.querySelector('input[name="plan"][value="full"]').checked = true;
      var methods = form.querySelector("[data-hs-methods]");
      if (methods) {
        methods.hidden = status.methods.length < 2;
        if (status.methods.length === 1) form.querySelector('input[name="method"][value="' + status.methods[0] + '"]').checked = true;
      }
      summarise(form);
    }
  }

  // "You will pay $500 today…" under the registration form, and on its button.
  function summarise(form) {
    var summary = form.querySelector("[data-hs-summary]");
    var button = form.querySelector("[data-hs-submit]");
    var share = form.querySelector('input[name="share"]:checked');
    if (!share) {
      summary.textContent = "Choose a share to see what you will pay today.";
      button.textContent = "Continue to payment";
      return;
    }
    var deposit = Number(form.getAttribute("data-deposit") || 50);
    var price = Number(share.getAttribute("data-price"));
    var plan = form.querySelector('input[name="plan"]:checked');
    var instalment = plan && plan.value === "instalment";
    var method = form.querySelector('input[name="method"]:checked');
    var etransfer = method && method.value === "etransfer" && !form.querySelector("[data-hs-methods]").hidden;
    var now = instalment ? Math.round(price * deposit) / 100 : price;
    var text = share.getAttribute("data-name") + ": " + share.getAttribute("data-pickups") + " boxes, " + share.getAttribute("data-frequency") + ". ";
    text += etransfer ? "You will send " + money(now) + " by e-transfer" : "You will pay " + money(now) + " today";
    text += instalment ? ", and " + money(price - now) + " by " + form.getAttribute("data-due") + "." : ", the full season price.";
    summary.textContent = text;
    button.textContent = etransfer ? "Reserve and get e-transfer instructions" : "Continue to payment: " + money(now);
  }

  function landingPage() {
    var params = new URLSearchParams(location.search);
    var error = params.get("error");
    var box = document.getElementById("hs-error");
    if (error && box) {
      box.textContent = ERRORS[error] || ERRORS.unavailable;
      box.hidden = false;
      box.focus();
    }

    // "Reserve a Family Share" buttons pre-select that share in whichever form is showing.
    all("[data-hs-pick]").forEach(function (link) {
      link.addEventListener("click", function () {
        var key = link.getAttribute("data-hs-pick");
        all('[data-hs-form] input[name="share"][value="' + key + '"]').forEach(function (input) {
          if (!input.disabled) input.checked = true;
        });
        var form = document.querySelector('[data-hs-form="register"]');
        if (form) summarise(form);
      });
    });

    var form = document.querySelector('[data-hs-form="register"]');
    if (form) {
      form.addEventListener("change", function () {
        summarise(form);
      });
      summarise(form);
    }

    // Counts the visit. Nothing about the visitor is sent.
    try {
      fetch(API + "/visit", { method: "POST", keepalive: true });
    } catch (e) {}
  }

  function thanksPage(root) {
    var params = new URLSearchParams(location.search);
    var kind = params.get("s");
    var ref = params.get("ref");
    var block = root.querySelector('[data-hs-thanks-for="' + (kind || "") + '"]');
    if (!block) return;
    all("[data-hs-thanks-for]", root).forEach(function (el) {
      el.hidden = el !== block;
    });
    if (!ref || (kind !== "paid" && kind !== "pending")) return;

    function fill(data) {
      all("[data-hs-field]", block).forEach(function (el) {
        var value = data[el.getAttribute("data-hs-field")];
        if (Array.isArray(value)) {
          el.textContent = "";
          value.forEach(function (item) {
            var li = document.createElement("li");
            li.textContent = item;
            el.appendChild(li);
          });
        } else el.textContent = value == null ? "" : value;
      });
      all("[data-hs-if]", block).forEach(function (el) {
        el.hidden = !data[el.getAttribute("data-hs-if")];
      });
    }

    // The payment provider tells the server a moment after sending the visitor back, so ask a few times.
    var tries = 0;
    (function ask() {
      fetch(API + "/confirmation?ref=" + encodeURIComponent(ref))
        .then(function (res) {
          return res.ok ? res.json() : null;
        })
        .then(function (data) {
          if (data && kind === "pending") return fill(data);
          if (data && data.status === "confirmed") {
            fill(data);
            block.querySelector("[data-hs-waiting]").hidden = true;
            block.querySelector("[data-hs-confirmed]").hidden = false;
          } else if (++tries < 10) setTimeout(ask, 2000);
          else {
            block.querySelector("[data-hs-waiting]").hidden = true;
            block.querySelector("[data-hs-slow]").hidden = false;
          }
        })
        .catch(function () {
          if (++tries < 10) setTimeout(ask, 2000);
        });
    })();
  }

  var thanks = document.querySelector("[data-hs-thanks]");
  if (thanks) return thanksPage(thanks);

  if (document.querySelector("[data-hs-page]")) landingPage();
  if (!document.querySelector("[data-hs-show]")) return;
  fetch(API + "/status")
    .then(function (res) {
      return res.ok ? res.json() : null;
    })
    .then(function (status) {
      // Without the live numbers (for example on `hugo server`), keep what the build rendered.
      if (status && status.live) apply(status);
    })
    .catch(function () {});
})();
