import { test, expect, mock } from 'bun:test';
import { get } from 'svelte/store';
let respond: (url:string,init?:RequestInit)=>Promise<Response>;
mock.module('$lib/authSession',()=>({getAuthToken:()=> 'fixture-token',onAuthSessionCleared:()=>()=>{}}));
mock.module('$lib/serverUrl',()=>({getServerUrl:()=> 'https://fixture.invalid'}));
mock.module('./api/channelAccess',()=>({fetchChannel:(_channel:string,url:string,init?:RequestInit)=>respond(url,init)}));
mock.module('./fileLinks/uploadLinkStore',()=>({signUploadUrl:(url:string)=>url}));
mock.module('./groupAccess',()=>({groupMembership:{realm:()=>{},onContextChanged:()=>()=>{},onRevoked:()=>()=>{}}}));
const {createForumWorkspace}=await import('./forumStore');
const post={post_id:'starter',thread_id:'thread',channel_id:'forum',author_user_id:2,title:'Title',body:'Body',is_thread_starter:true,created_at_micros:1};
const json=(body:unknown,status=200)=>Promise.resolve(new Response(JSON.stringify(body),{status}));
test('confirmed deletion removes the thread and clears its selected view',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');w.forumSelectedThreadIdStore.set('thread');
 respond=(_url,init)=>{expect(init?.method).toBe('DELETE');return json({deleted:true});};
 expect(await w.deleteForumPost('forum','thread','starter')).toBe(true);expect(get(w.forumThreadsStore)).toEqual([]);expect(get(w.forumSelectedThreadIdStore)).toBeNull();w.dispose();
});
test('rejected deletion keeps the post visible and surfaces an error',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');respond=()=>json({},403);
 expect(await w.deleteForumPost('forum','thread','starter')).toBe(false);expect(get(w.forumThreadsStore)).toHaveLength(1);expect(get(w.forumErrorStore)).toContain('403');w.dispose();
});
test('late acknowledgement does not mutate a replacement channel',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');let resolve!:(value:Response)=>void;respond=()=>new Promise(done=>resolve=done);
 const pending=w.deleteForumPost('forum','thread','starter');respond=()=>json({threads:[{...post,post_id:'new',channel_id:'other'}]});await w.loadThreads('other');resolve(new Response('{"deleted":true}'));
 expect(await pending).toBe(false);expect(get(w.forumThreadsStore)[0].post_id).toBe('new');w.dispose();
});
test('a refused edit, deletion or solution shows the server reason',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');
 respond=()=>json({error:'Only the author, or staff who outrank the author, can delete this post'},403);
 expect(await w.deleteForumPost('forum','thread','starter')).toBe(false);expect(get(w.forumErrorStore)).toBe('Only the author, or staff who outrank the author, can delete this post');
 respond=()=>json({error:"Only the author, or staff who outrank the author, can edit this post's text"},403);
 expect(await w.updateForumPost('forum','thread','starter',{body:'new'})).toBeNull();expect(get(w.forumErrorStore)).toBe("Only the author, or staff who outrank the author, can edit this post's text");
 respond=()=>json({error:'Only the thread\'s author, or staff who outrank them, can choose its solution'},403);
 expect(await w.markSolution('forum','thread','starter')).toBeNull();expect(get(w.forumErrorStore)).toContain('choose its solution');
 expect(get(w.forumThreadsStore)[0].body).toBe('Body');w.dispose();
});
test('renaming a category re-sends each thread title and tags',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[{...post,tags:['kept'],category:'General'}]});await w.loadThreads('forum');
 const sent:unknown[]=[];respond=(_url,init)=>{if(init?.method==='PUT'){sent.push(JSON.parse(String(init.body)));return json({...post,tags:['kept'],category:'Renamed'});}return json({threads:[]});};
 expect(await w.renameForumCategory('forum','General','Renamed')).toBe(true);
 expect(sent).toEqual([{body:'Body',title:'Title',tags:['kept'],category:'Renamed'}]);w.dispose();
});
test('a refused new thread, reply or vote shows the server reason',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');
 respond=()=>json({error:'You are muted in this channel'},403);
 expect(await w.createThread('forum','B','T',[])).toBeNull();expect(get(w.forumErrorStore)).toBe('You are muted in this channel');
 w.forumErrorStore.set(null);
 expect(await w.createPost('forum','thread','B')).toBeNull();expect(get(w.forumErrorStore)).toBe('You are muted in this channel');
 w.forumErrorStore.set(null);
 expect(await w.votePost('forum','thread','starter','up')).toBeNull();expect(get(w.forumErrorStore)).toBe('You are muted in this channel');
 expect(get(w.forumThreadsStore)).toHaveLength(1);expect(get(w.forumThreadsStore)[0].votes_up).toBe(0);w.dispose();
});
test('a refused new thread, reply or vote without a JSON reason keeps the fallback text',async()=>{
 const w=createForumWorkspace();respond=()=>json({threads:[post]});await w.loadThreads('forum');
 respond=()=>Promise.resolve(new Response('nope',{status:403,statusText:'Forbidden'}));
 expect(await w.createThread('forum','B','T',[])).toBeNull();expect(get(w.forumErrorStore)).toBe('Failed to create thread: Forbidden');
 expect(await w.createPost('forum','thread','B')).toBeNull();expect(get(w.forumErrorStore)).toBe('Failed to create post: Forbidden');
 expect(await w.votePost('forum','thread','starter','up')).toBeNull();expect(get(w.forumErrorStore)).toBe('Failed to vote: Forbidden');
 expect(get(w.forumThreadsStore)).toHaveLength(1);w.dispose();
});
