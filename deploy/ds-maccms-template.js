// Auto-generated source module (AppleCMS / 苹果CMS v10 JSON API).
// Placeholders are replaced by drama-social's generator.
var API = "__API_URL__";
var SITE = "__SITE_URL__";
var SOURCE_NAME = "__SOURCE_NAME__";
var UA = "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/124.0 Safari/537.36";

function trim(value) {
  return String(value == null ? "" : value).replace(/\s+/g, " ").trim();
}

function fetchJson(params) {
  var url = API + (API.indexOf("?") >= 0 ? "&" : "?") + params;
  var response = host.fetch({
    method: "GET",
    url: url,
    headers: {
      "User-Agent": UA,
      Accept: "application/json, text/plain, */*",
      "Accept-Language": "zh-CN,zh;q=0.9",
      Referer: SITE + "/",
    },
    timeoutMs: 25000,
    anyStatus: true,
    followRedirects: true,
    limit: 8 * 1024 * 1024,
  });
  if (response.status !== 200) {
    throw new Error(SOURCE_NAME + " 接口返回 " + response.status);
  }
  var body = String(response.body || "");
  var start = body.indexOf("{");
  if (start < 0) {
    throw new Error(SOURCE_NAME + " 返回的内容不是 JSON");
  }
  var data;
  try {
    data = JSON.parse(body.slice(start));
  } catch (failure) {
    throw new Error(SOURCE_NAME + " 数据解析失败");
  }
  if (!data || !Array.isArray(data.list)) {
    throw new Error(SOURCE_NAME + " 接口数据格式不对");
  }
  return data;
}

function categoryList() {
  var cached = host.cacheGet("categories-v1");
  if (cached) {
    try {
      var parsed = JSON.parse(String(cached));
      if (Array.isArray(parsed) && parsed.length) return parsed;
    } catch (failure) {}
  }
  var data = fetchJson("ac=list&pg=1");
  var list = [{ id: "", name: "全部" }];
  var classes = Array.isArray(data.class) ? data.class : [];
  for (var i = 0; i < classes.length; i++) {
    var item = classes[i] || {};
    var id = trim(item.type_id);
    var name = trim(item.type_name);
    if (id !== "" && name !== "") list.push({ id: id, name: name });
  }
  host.cacheSet("categories-v1", JSON.stringify(list), 6 * 60 * 60 * 1000);
  return list;
}

function categories() {
  return categoryList();
}

function validCategory(category) {
  if (category === "" || category == null) return true;
  var list = categoryList();
  for (var i = 0; i < list.length; i++) {
    if (String(list[i].id) === String(category)) return true;
  }
  return false;
}

function numberOf(text) {
  var match = trim(text).match(/(\d{1,5})/);
  return match ? parseInt(match[1], 10) : 0;
}

function episodeCount(remarks, total) {
  var text = trim(remarks);
  var match = text.match(/(?:更新至|更新到|全|共)?\s*第?\s*(\d{1,4})\s*[集期话話回节節]/);
  if (match) return parseInt(match[1], 10);
  match = text.match(/全\s*(\d{1,4})\s*[集期话話回节節]?/);
  if (match) return parseInt(match[1], 10);
  var value = parseInt(trim(total), 10);
  return value > 0 && value < 10000 ? value : 0;
}

function dramaOf(row) {
  if (!row) return null;
  var id = trim(row.vod_id);
  if (id === "") return null;
  var name = trim(row.vod_name);
  if (name === "") name = "剧集 " + id;
  var remarks = trim(row.vod_remarks);
  var tags = [];
  var classes = trim(row.vod_class);
  if (classes !== "") {
    var parts = classes.split(/[,，、]/);
    for (var i = 0; i < parts.length; i++) {
      var tag = trim(parts[i]);
      if (tag !== "" && tags.indexOf(tag) < 0) tags.push(tag);
    }
  }
  var description = trim(row.vod_content || row.vod_blurb || "");
  var cover = trim(row.vod_pic);
  return {
    id: host.dramaId(id),
    source: host.source,
    sourceId: id,
    title: name,
    name: name,
    description: description.slice(0, 12000),
    cover: cover,
    coverUrl: cover,
    episodes: episodeCount(remarks, row.vod_total),
    category: trim(row.type_name),
    tags: tags,
    releaseStatus: /完结|全集|已完结/.test(remarks) ? "finished" : "",
    badge: remarks,
  };
}

function pageOf(data, page) {
  var items = [];
  var rows = data.list || [];
  for (var i = 0; i < rows.length; i++) {
    var drama = dramaOf(rows[i]);
    if (drama) items.push(drama);
  }
  var pagecount = parseInt(data.pagecount, 10) || 0;
  return {
    items: items,
    hasMore: pagecount > 0 ? page < pagecount : items.length > 0,
    page: page,
  };
}

function catalogPage(page, category) {
  if (!Number.isInteger(page) || page < 1 || page > 5000) {
    throw new Error(SOURCE_NAME + " 页码无效");
  }
  var params = "ac=list&pg=" + page;
  if (category !== "" && category != null) {
    params += "&t=" + encodeURIComponent(String(category));
  }
  return pageOf(fetchJson(params), page);
}

function search(page, query) {
  var keyword = trim(query);
  if (keyword === "") return { items: [], hasMore: false, page: page };
  if (Array.from(keyword).length > 60) {
    throw new Error(SOURCE_NAME + " 搜索词太长");
  }
  var params = "ac=list&pg=" + page + "&wd=" + encodeURIComponent(keyword);
  return pageOf(fetchJson(params), page);
}

function playGroups(row) {
  var groups = String(row.vod_play_url || "").split("$$$");
  var result = [];
  for (var g = 0; g < groups.length; g++) {
    var pieces = groups[g].split("#");
    var group = [];
    for (var i = 0; i < pieces.length; i++) {
      var piece = String(pieces[i] || "");
      var cut = piece.indexOf("$");
      if (cut < 0) continue;
      var title = trim(piece.slice(0, cut));
      var url = trim(piece.slice(cut + 1));
      if (url === "") continue;
      group.push({ title: title, url: url });
    }
    if (group.length) result.push(group);
  }
  return result;
}

function pickPlayGroup(row) {
  var groups = playGroups(row);
  for (var i = 0; i < groups.length; i++) {
    for (var j = 0; j < groups[i].length; j++) {
      if (/\.(m3u8|mp4)(\?|$)/i.test(groups[i][j].url)) return groups[i];
    }
  }
  return groups.length ? groups[groups.length - 1] : [];
}

function detail(sourceId) {
  var id = trim(sourceId);
  if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) {
    throw new Error(SOURCE_NAME + " 剧集编号无效");
  }
  var data = fetchJson("ac=detail&ids=" + encodeURIComponent(id));
  var row = (data.list || [])[0];
  if (!row) throw new Error(SOURCE_NAME + " 找不到这部剧");
  var drama = dramaOf(row);
  if (!drama) throw new Error(SOURCE_NAME + " 剧集信息无效");
  var plays = pickPlayGroup(row);
  if (!plays.length) throw new Error(SOURCE_NAME + " 这部剧没有可用的播放地址");
  var chapters = [];
  for (var i = 0; i < plays.length; i++) {
    chapters.push({
      id: host.chapterId(id, String(i + 1)),
      source: host.source,
      title: plays[i].title || "第 " + (i + 1) + " 集",
      currentEpisode: i + 1,
      videoUrl: plays[i].url,
      referer: SITE + "/",
      vip: false,
    });
  }
  if (!drama.episodes) drama.episodes = chapters.length;
  return { drama: drama, chapters: chapters };
}

function resolveMedia(task) {
  var chapter = (task && task.chapter) || {};
  var url = trim(chapter.videoUrl);
  if (url === "") {
    throw new Error(SOURCE_NAME + " 没有播放地址，请刷新详情");
  }
  return host.finishMedia({
    url: url,
    referer: trim(chapter.referer) || (SITE + "/"),
  });
}

module.exports = {
  validCategory: validCategory,
  categories: categories,
  catalogPage: catalogPage,
  search: search,
  detail: detail,
  resolveMedia: resolveMedia,
};
