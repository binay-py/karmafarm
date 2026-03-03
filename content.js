// Reddit DOM scraper — injected on-demand via chrome.scripting.executeScript
(() => {
  const url = window.location.href;
  const pathParts = window.location.pathname.split("/").filter(Boolean);

  // ===== Rich text extractor (preserves code, links, lists, structure) =====
  function extractRichText(el) {
    if (!el) return "";
    const parts = [];
    el.childNodes.forEach((node) => {
      if (node.nodeType === Node.TEXT_NODE) {
        parts.push(node.textContent);
        return;
      }
      if (node.nodeType !== Node.ELEMENT_NODE) return;
      const tag = node.tagName.toLowerCase();

      if (tag === "pre" || tag === "code") {
        const code = node.textContent.trim();
        if (node.closest("pre") && tag === "code") return; // avoid double
        parts.push("\n```\n" + code + "\n```\n");
      } else if (tag === "a") {
        const href = node.getAttribute("href") || "";
        const linkText = node.textContent.trim();
        if (href && linkText) parts.push("[" + linkText + "](" + href + ")");
        else parts.push(linkText);
      } else if (tag === "blockquote") {
        const bqText = extractRichText(node).trim().split("\n").map((l) => "> " + l).join("\n");
        parts.push("\n" + bqText + "\n");
      } else if (tag === "ul" || tag === "ol") {
        node.querySelectorAll("li").forEach((li, i) => {
          const prefix = tag === "ol" ? (i + 1) + ". " : "- ";
          parts.push("\n" + prefix + li.textContent.trim());
        });
        parts.push("\n");
      } else if (tag === "p") {
        parts.push("\n" + extractRichText(node) + "\n");
      } else if (tag === "strong" || tag === "b") {
        parts.push("**" + node.textContent.trim() + "**");
      } else if (tag === "em" || tag === "i") {
        parts.push("*" + node.textContent.trim() + "*");
      } else if (tag === "br") {
        parts.push("\n");
      } else {
        parts.push(extractRichText(node));
      }
    });
    return parts.join("").replace(/\n{3,}/g, "\n\n").trim();
  }

  // ===== Extract subreddit =====
  let subreddit = "";
  const subIdx = pathParts.indexOf("r");
  if (subIdx !== -1 && pathParts[subIdx + 1]) {
    subreddit = pathParts[subIdx + 1];
  }

  // ===== Detect page type =====
  const isOldReddit = url.includes("old.reddit.com");
  const isShReddit = url.includes("sh.reddit.com");
  const isSubmitPage = pathParts.includes("submit") || url.includes("/submit");

  // ===== Submit/Create page — return early with minimal data =====
  if (isSubmitPage) {
    // Scrape available flairs (Reddit DOM varies across versions)
    const availableFlairs = [];
    const flairSelectors = [
      // New Reddit flair buttons/chips
      "faceplate-tracker[noun='flair'] button",
      "faceplate-tracker[noun='post_flair'] button",
      "[data-testid='post-flair-button']",
      // Flair picker dropdown items
      ".flair-selector li a",
      "[role='option'][data-flair]",
      // shreddit flair elements
      "shreddit-post-flair-picker button[slot='flair']",
      "shreddit-flair-picker [role='option']",
      // Old Reddit flair options
      ".flairselector li a[title]",
      ".flairoptionpane a.flairselectbtn",
      // Generic flair list items
      "[class*='flair'] [role='option']",
      "[class*='Flair'] button",
    ];
    for (const sel of flairSelectors) {
      try {
        const els = document.querySelectorAll(sel);
        els.forEach((el) => {
          const text = el.getAttribute("title") || el.getAttribute("data-flair") || el.textContent?.trim() || "";
          if (text && text.length < 100 && !availableFlairs.includes(text)) {
            availableFlairs.push(text);
          }
        });
      } catch (_) {}
      if (availableFlairs.length > 0) break;
    }

    return {
      subreddit,
      postTitle: "",
      postBody: "",
      focusedComment: null,
      isCommentPermalink: false,
      isSubmitPage: true,
      topicContext: subreddit ? "r/" + subreddit : "",
      allComments: [],
      opUsername: "",
      loggedInUser: "",
      availableFlairs,
    };
  }

  // ===== Extract OP (post author) username =====
  let opUsername = "";
  if (isOldReddit) {
    const opEl = document.querySelector(".top-matter .author");
    if (opEl) opUsername = opEl.textContent.trim();
  } else {
    const shredditPost = document.querySelector("shreddit-post");
    if (shredditPost) {
      opUsername = shredditPost.getAttribute("author") || "";
    }
    if (!opUsername) {
      const authorEl = document.querySelector("[data-testid='post_author_link']");
      if (authorEl) opUsername = authorEl.textContent.replace(/^u\//, "").trim();
    }
  }

  // ===== Extract post title =====
  let postTitle = "";
  if (isOldReddit) {
    const el = document.querySelector("a.title.may-blank");
    if (el) postTitle = el.textContent.trim();
  } else {
    // new reddit + sh.reddit
    const el =
      document.querySelector("shreddit-post") ||
      document.querySelector("[data-testid='post-container']");
    if (el) {
      postTitle =
        el.getAttribute("post-title") ||
        el.querySelector("h1")?.textContent?.trim() ||
        "";
    }
    if (!postTitle) {
      const h1 = document.querySelector("h1");
      if (h1) postTitle = h1.textContent.trim();
    }
  }

  // ===== Extract post body =====
  let postBody = "";
  if (isOldReddit) {
    const el = document.querySelector(".usertext-body .md");
    if (el) postBody = extractRichText(el);
  } else {
    const el =
      document.querySelector('[slot="text-body"]') ||
      document.querySelector("[data-testid='post-rtjson-content']") ||
      document.querySelector(".RichTextJSON-root");
    if (el) postBody = extractRichText(el);
  }

  // ===== Detect comment permalink =====
  // URL pattern: /comments/postId/slug/commentId/
  const commentsIdx = pathParts.indexOf("comments");
  const isCommentPermalink =
    commentsIdx !== -1 && pathParts.length > commentsIdx + 3;

  // ===== Shadow DOM helper =====
  function queryShadow(el, selector) {
    const direct = el.querySelector(selector);
    if (direct) return direct;
    if (el.shadowRoot) {
      const shadow = el.shadowRoot.querySelector(selector);
      if (shadow) return shadow;
    }
    // Try only direct children and known web component children with shadow roots (limit depth)
    const candidates = el.querySelectorAll("shreddit-comment, shreddit-post, shreddit-composer, faceplate-form, faceplate-tracker");
    for (const child of candidates) {
      if (child.shadowRoot) {
        const found = child.shadowRoot.querySelector(selector);
        if (found) return found;
      }
    }
    return null;
  }

  // ===== Comment body extractor (with shadow DOM fallback) =====
  function getCommentBody(el) {
    return el.querySelector('[slot="comment"]') ||
      el.querySelector("[data-testid='comment'] .md") ||
      el.querySelector(".md") ||
      el.querySelector("p") ||
      queryShadow(el, '[slot="comment"]') ||
      queryShadow(el, ".md") ||
      queryShadow(el, "p");
  }

  // ===== Extract focused comment (if on comment permalink) =====
  let focusedComment = "";
  if (isCommentPermalink) {
    if (isOldReddit) {
      const entry = document.querySelector(".sitetable.nestedlisting > .comment .usertext-body .md");
      if (entry) focusedComment = extractRichText(entry);
    } else {
      const commentId = pathParts[commentsIdx + 3];
      const targeted =
        document.querySelector(`shreddit-comment[thingid="t1_${commentId}"]`) ||
        document.querySelector(`shreddit-comment[thing-id="t1_${commentId}"]`) ||
        document.querySelector(`[data-comment-id="${commentId}"]`) ||
        document.querySelector(`#t1_${commentId}`);
      if (targeted) {
        const bodyEl = getCommentBody(targeted);
        if (bodyEl) focusedComment = extractRichText(bodyEl);
      }
      if (!focusedComment) {
        const first =
          document.querySelector("shreddit-comment [slot='comment']") ||
          document.querySelector("[data-testid='comment'] .md") ||
          document.querySelector("[data-comment-id] .md");
        if (first) focusedComment = extractRichText(first);
      }
    }
  }

  // ===== Helper: extract parent comment chain =====
  function getParentChain(el, isOld) {
    const chain = [];
    let current = el;
    // Walk up the DOM to find parent comments (max 3 levels)
    for (let i = 0; i < 3; i++) {
      let parentComment = null;
      if (isOld) {
        // Old reddit: .comment > .child > .comment (go up to grandparent .comment)
        const parentChild = current.parentElement?.closest(".child");
        if (parentChild) parentComment = parentChild.parentElement?.closest(".comment");
      } else {
        // New reddit: shreddit-comment elements are nested
        parentComment = current.parentElement?.closest("shreddit-comment");
        // Fallback: use parentid / parent-id attribute to find parent
        if (!parentComment || parentComment === current) {
          const parentId = current.getAttribute("parentid") || current.getAttribute("parent-id");
          if (parentId) {
            parentComment = document.querySelector(`shreddit-comment[thingid="${parentId}"]`) ||
              document.querySelector(`shreddit-comment[thing-id="${parentId}"]`) ||
              document.querySelector(`[data-comment-id="${parentId.replace('t1_', '')}"]`);
          }
        }
      }
      if (!parentComment || parentComment === current) break;
      current = parentComment;

      let pAuthor, pBodyEl;
      if (isOld) {
        pAuthor = parentComment.querySelector(".author")?.textContent?.trim() || "unknown";
        pBodyEl = parentComment.querySelector(".usertext-body .md");
      } else {
        pAuthor = parentComment.getAttribute("author") ||
          parentComment.querySelector("[slot='authorName']")?.textContent?.trim() || "unknown";
        pBodyEl = getCommentBody(parentComment);
      }
      const pBody = pBodyEl ? extractRichText(pBodyEl) : "";
      if (pBody) {
        const pIsOP = pAuthor === opUsername;
        chain.unshift({ author: pAuthor, text: pBody, isOP: pIsOP });
      }
    }
    return chain;
  }

  // ===== All visible comments (with author + rich text + thread context) =====
  const allComments = [];
  const seenTexts = new Set(); // deduplicate
  if (isOldReddit) {
    document
      .querySelectorAll(".comment")
      .forEach((el) => {
        if (allComments.length >= 80) return;
        const author = el.querySelector(".author")?.textContent?.trim() || "unknown";
        const bodyEl = el.querySelector(".usertext-body .md");
        const body = bodyEl ? extractRichText(bodyEl) : "";
        const plainPreview = bodyEl?.textContent?.trim() || "";
        if (body && !seenTexts.has(plainPreview)) {
          seenTexts.add(plainPreview);
          const hasCode = !!bodyEl?.querySelector("pre, code");
          const hasLinks = !!bodyEl?.querySelector("a");
          const hasQuote = !!bodyEl?.querySelector("blockquote");
          const hasList = !!bodyEl?.querySelector("ul, ol");
          const parentChain = getParentChain(el, true);
          allComments.push({ author, text: body, isOP: author === opUsername, index: allComments.length, hasCode, hasLinks, hasQuote, hasList, parentChain });
        }
      });
  } else {
    const rawCommentEls = document.querySelectorAll(
      "shreddit-comment, [data-testid='comment'], [id^='t1_'], div[thingid^='t1_'], [data-comment-id]"
    );
    // Filter out elements nested inside another matched element to avoid duplicates
    const commentEls = [...rawCommentEls].filter((el) => {
      for (const other of rawCommentEls) {
        if (other !== el && other.contains(el)) return false;
      }
      return true;
    });
    commentEls.forEach((el) => {
      if (allComments.length >= 80) return;
      const author =
        el.getAttribute("author") ||
        el.querySelector("[slot='authorName']")?.textContent?.trim() ||
        el.querySelector("a[href*='/user/']")?.textContent?.replace(/^u\//, "").trim() ||
        "unknown";
      const bodyEl = getCommentBody(el);
      const body = bodyEl ? extractRichText(bodyEl) : "";
      const plainPreview = bodyEl?.textContent?.trim() || "";
      if (body && !seenTexts.has(plainPreview)) {
        seenTexts.add(plainPreview);
        const hasCode = !!bodyEl?.querySelector("pre, code");
        const hasLinks = !!bodyEl?.querySelector("a");
        const hasQuote = !!bodyEl?.querySelector("blockquote");
        const hasList = !!bodyEl?.querySelector("ul, ol");
        const parentChain = getParentChain(el, false);
        allComments.push({ author, text: body, isOP: author === opUsername, index: allComments.length, hasCode, hasLinks, hasQuote, hasList, parentChain });
      }
    });
  }

  // Top 5 for context string
  const topComments = allComments.slice(0, 5).map((c) => c.text);

  // ===== Build topicContext string =====
  let topicContext = "";

  if (postTitle) {
    topicContext += "Post: " + postTitle + "\n";
  }
  if (postBody) {
    const trimmed = postBody.length > 1500 ? postBody.slice(0, 1500) + "..." : postBody;
    topicContext += "Body: " + trimmed + "\n";
  }
  if (focusedComment) {
    topicContext += "\n[REPLY TO THIS COMMENT]: " + focusedComment + "\n";
  }
  if (topComments.length > 0 && !focusedComment) {
    topicContext += "\nTop comments:\n";
    topComments.forEach((c, i) => {
      const trimmed = c.length > 200 ? c.slice(0, 200) + "..." : c;
      topicContext += (i + 1) + ". " + trimmed + "\n";
    });
  }

  // ===== Extract logged-in username =====
  let loggedInUser = "";
  if (isOldReddit) {
    const userEl = document.querySelector(".user a");
    if (userEl) loggedInUser = userEl.textContent.trim();
  } else {
    // New Reddit: shreddit-app stores user info in various attributes
    const shredditApp = document.querySelector("shreddit-app");
    if (shredditApp) {
      // Try multiple attribute names Reddit has used
      loggedInUser = shredditApp.getAttribute("user") ||
        shredditApp.getAttribute("current-user") ||
        shredditApp.getAttribute("user-name") ||
        shredditApp.getAttribute("username") || "";
      // Also try reading all attributes for one containing the username pattern
      if (!loggedInUser) {
        for (const attr of shredditApp.attributes) {
          if (attr.name.includes("user") && attr.value && !attr.value.includes(" ") &&
              attr.value.length > 2 && attr.value.length < 30 && attr.value !== "true" && attr.value !== "false") {
            loggedInUser = attr.value;
            break;
          }
        }
      }
    }
    // Fallback: look for the user profile/avatar link in the header/nav
    if (!loggedInUser) {
      const selectors = [
        "#user-drawer-content a[href*='/user/']",
        "[data-testid='user-drawer-button']",
        "header a[href*='/user/']",
        "nav a[href*='/user/']",
        "faceplate-tracker[source='profile'] a[href*='/user/']",
        "a[data-click-id='user'] span",
        "#email-collection-tooltip-id",
      ];
      for (const sel of selectors) {
        const el = document.querySelector(sel);
        if (el) {
          // Try href first
          const href = el.getAttribute("href") || "";
          const hrefMatch = href.match(/\/user\/([A-Za-z0-9_-]+)/);
          if (hrefMatch && hrefMatch[1] !== "me") {
            loggedInUser = hrefMatch[1];
            break;
          }
          // Try text content
          const txt = el.textContent?.replace(/^u\//, "").trim() || "";
          if (txt && txt.length > 1 && txt.length < 30 && !txt.includes(" ")) {
            loggedInUser = txt;
            break;
          }
        }
      }
    }
    // Fallback: check Reddit's embedded JSON config
    if (!loggedInUser) {
      try {
        const scripts = document.querySelectorAll("script[id='data']");
        for (const s of scripts) {
          const data = JSON.parse(s.textContent);
          if (data?.user?.session?.unsafeLoggedOut === false && data?.user?.session?.user?.username) {
            loggedInUser = data.user.session.user.username;
            break;
          }
        }
      } catch (_) {}
    }
    // Fallback: meta tag
    if (!loggedInUser) {
      const meta = document.querySelector("meta[name='username']");
      if (meta) loggedInUser = meta.getAttribute("content") || "";
    }
  }

  return {
    subreddit,
    postTitle,
    postBody: postBody.slice(0, 1500),
    focusedComment,
    isCommentPermalink,
    isSubmitPage: false,
    topicContext: topicContext.trim(),
    allComments,
    opUsername,
    loggedInUser,
  };
})();
