// Harvest Share pages: keeps the landing page and the home page feature in step with the live
// numbers from /api/harvest-share/status, and fills in the thank-you page after a sign-up.
//
// The pages work without this script: Hugo renders the state that applied when the site was
// built, the form is an ordinary form, and the server enforces the ten boxes a week. The script
// only corrects what is shown (places left, waitlist) and adds the payment summary.
(function () {
  var API = "/api/harvest-share";

  var ERRORS = {
    details: "Please check your name and email address, and choose a share.",
    phone: "We couldn't read that phone number. Please enter all 10 digits, for example 604-555-0123.",
    "sms-phone": "Please add a mobile number to get text reminders, or untick text messages.",
    terms: "Please accept the membership terms to continue.",
    "already-registered": "You have already signed up for that share with this email address. Check your inbox for our email, or write to us if something looks wrong.",
    closed: "Sign-ups aren't open right now.",
    unavailable: "Something went wrong on our side and your details were not saved. Please try again, or email us.",
  };

  var money = function (amount) {
    return "$" + Number(amount).toLocaleString("en-CA", { maximumFractionDigits: 2 });
  };
  var all = function (selector, root) {
    return Array.prototype.slice.call((root || document).querySelectorAll(selector));
  };
  var live = null;

  // Which blocks are visible, from the live status. Matches partials/harvest-share/state.html.
  function tokensFor(status) {
    var tokens = [status.state];
    if (status.state !== "open") return tokens;
    Object.keys(status.shares).forEach(function (key) {
      tokens.push(key + (status.shares[key].remaining > 0 ? "-available" : "-soldout"));
    });
    tokens.push(status.remaining > 0 ? "register" : "soldout");
    return tokens;
  }

  function apply(status) {
    live = status;
    var tokens = tokensFor(status);
    all("[data-hs-show]").forEach(function (el) {
      var wanted = el.getAttribute("data-hs-show").split(" ");
      el.hidden = !wanted.some(function (token) {
        return tokens.indexOf(token) !== -1;
      });
    });
    all("[data-hs-remaining]").forEach(function (el) {
      var share = status.shares[el.getAttribute("data-hs-remaining")];
      if (!share || status.state !== "open") return;
      var n = share.remaining;
      el.textContent = n <= 0 ? "No places left: join the waitlist" : n <= 5 ? "Only " + n + (n === 1 ? " place" : " places") + " left" : n + " places left";
      el.hidden = false;
    });
    var form = document.querySelector('[data-hs-form="register"]');
    if (form) {
      all("[data-hs-instalment]", form).forEach(function (el) {
        el.hidden = !status.instalments;
      });
      if (!status.instalments) form.querySelector('input[name="plan"][value="full"]').checked = true;
      summarise(form);
    }
  }

  // What happens next, under the form and on its button.
  function summarise(form) {
    var summary = form.querySelector("[data-hs-summary]");
    var button = form.querySelector("[data-hs-submit]");
    var share = form.querySelector('input[name="share"]:checked');
    if (!share) {
      summary.hidden = true;
      button.textContent = live && live.remaining <= 0 ? "Join the waitlist" : "Sign up";
      return;
    }
    var full = live && live.shares[share.value] && live.shares[share.value].remaining <= 0;
    if (full) {
      summary.textContent = "There are no " + share.getAttribute("data-name") + " places left, so we'll put you on the waitlist. Nothing to pay.";
      summary.hidden = false;
      button.textContent = "Join the waitlist";
      return;
    }
    var deposit = Number(form.getAttribute("data-deposit") || 50);
    var days = Number(form.getAttribute("data-pay-days") || 7);
    var price = Number(share.getAttribute("data-price"));
    var plan = form.querySelector('input[name="plan"]:checked');
    var instalment = plan && plan.value === "instalments" && !plan.closest("[data-hs-instalment]").hidden;
    var first = instalment ? Math.round(price * deposit) / 100 : price;
    var text = share.getAttribute("data-name") + ": " + share.getAttribute("data-pickups") + " boxes, " + share.getAttribute("data-frequency") + ". ";
    text += "We'll email you how to pay " + money(first) + " within " + days + " days";
    text += instalment ? ", and " + money(price - first) + " by " + form.getAttribute("data-due") + "." : ".";
    summary.textContent = text;
    summary.hidden = false;
    button.textContent = "Sign up";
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

    // "Sign up for a Full Share" buttons pre-select that share in the form.
    all("[data-hs-pick]").forEach(function (link) {
      link.addEventListener("click", function () {
        var input = document.querySelector('[data-hs-form] input[name="share"][value="' + link.getAttribute("data-hs-pick") + '"]');
        if (input) input.checked = true;
        var form = document.querySelector('[data-hs-form="register"]');
        if (form) summarise(form);
      });
    });

    var form = document.querySelector('[data-hs-form="register"]');
    if (form) {
      form.addEventListener("change", function () {
        summarise(form);
      });
      // The phone number: optional, but if anything is typed it has to have 10 digits, and text
      // reminders need one. Brackets, spaces, dashes and a leading 1 are all fine; a complete number
      // is tidied to 604-555-0123. The server checks the same things.
      var phone = form.querySelector('input[name="phone"]');
      var texts = form.querySelector('input[name="notify_sms"]');
      if (phone) {
        var tenDigits = function () {
          var digits = phone.value.replace(/\D/g, "");
          if (digits.length === 11 && digits.charAt(0) === "1") digits = digits.slice(1);
          return digits.length === 10 ? digits : null;
        };
        var checkPhone = function () {
          var typed = phone.value.trim() !== "";
          var wantsTexts = !!(texts && texts.checked);
          phone.required = wantsTexts;
          phone.setCustomValidity(
            typed && !tenDigits()
              ? "Please enter all 10 digits of the phone number, for example 604-555-0123."
              : !typed && wantsTexts
                ? "Please add a mobile number to get text reminders, or untick text messages."
                : "",
          );
        };
        phone.addEventListener("input", checkPhone);
        phone.addEventListener("blur", function () {
          var digits = tenDigits();
          if (digits) phone.value = digits.slice(0, 3) + "-" + digits.slice(3, 6) + "-" + digits.slice(6);
          checkPhone();
        });
        if (texts) texts.addEventListener("change", checkPhone);
        checkPhone();
      }
      form.addEventListener("submit", function () {
        // One click is enough; stops a double sign-up.
        var button = form.querySelector("[data-hs-submit]");
        setTimeout(function () {
          button.disabled = true;
        }, 0);
      });
      summarise(form);
    }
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
    if (!ref) return;
    fetch(API + "/confirmation?ref=" + encodeURIComponent(ref))
      .then(function (res) {
        return res.ok ? res.json() : null;
      })
      .then(function (data) {
        if (!data) return;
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
          var value = data[el.getAttribute("data-hs-if")];
          el.hidden = !value || (Array.isArray(value) && !value.length);
        });
        all("[data-hs-details]", block).forEach(function (el) {
          el.hidden = false;
        });
      })
      .catch(function () {});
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
